import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Insights, LiveEvent, Project, SessionDetail, SessionSummary, UsageStatus } from "../shared/types.ts";
import { computeUsage, DEFAULT_LIMITS } from "./limits.ts";
import { encodeProjectDir } from "./paths.ts";
import { startServer, type RunningServer } from "./server.ts";

const PROJECT = "z--tmp-demo";
const SID = "11111111-2222-3333-4444-555555555555";

function line(o: unknown): string { return JSON.stringify(o) + "\n"; }

function assistant(id: string, ts: string, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant", uuid: `u-${id}`, timestamp: ts, sessionId: SID, cwd: "z:\\tmp\\demo", version: "2.0.0",
    message: {
      id, model: "claude-test", role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 },
    },
    ...extra,
  };
}

let root: string;
let app: RunningServer;
let base: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "ct-test-"));
  const projects = join(root, "projects");
  await mkdir(join(projects, PROJECT), { recursive: true });
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  await writeFile(join(projects, PROJECT, `${SID}.jsonl`),
    line({ type: "user", uuid: "u1", timestamp: iso(60_000), sessionId: SID, cwd: "z:\\tmp\\demo", version: "2.0.0",
      message: { role: "user", content: "Hello tracker" } }) +
    line(assistant("msg_1", iso(50_000))));
  app = await startServer({ projectsDir: projects, port: 0, defaultProject: PROJECT, configDir: join(root, "cfg"), webRoot: join(root, "no-web") });
  base = app.url;
});

after(async () => {
  await app?.close();
  await rm(root, { recursive: true, force: true });
});

async function getJson<T>(path: string): Promise<{ status: number; body: T }> {
  const r = await fetch(base + path);
  return { status: r.status, body: (await r.json()) as T };
}

test("GET /api/projects", async () => {
  const { status, body } = await getJson<Project[]>("/api/projects");
  assert.equal(status, 200);
  assert.equal(body.length, 1);
  assert.equal(body[0].projectDir, PROJECT);
  assert.equal(body[0].sessions, 1);
});

test("GET /api/sessions (all and filtered)", async () => {
  const all = await getJson<SessionSummary[]>("/api/sessions");
  assert.equal(all.status, 200);
  assert.equal(all.body.length, 1);
  assert.equal(all.body[0].sessionId, SID);
  assert.equal(all.body[0].isLive, true);
  const none = await getJson<SessionSummary[]>("/api/sessions?project=other");
  assert.deepEqual(none.body, []);
});

test("GET /api/sessions/:id", async () => {
  const { status, body } = await getJson<SessionDetail>(`/api/sessions/${SID}`);
  assert.equal(status, 200);
  assert.equal(body.sessionId, SID);
  assert.ok(Array.isArray(body.llm) && body.llm.length === 1);
  assert.equal((await getJson("/api/sessions/nope")).status, 404);
});

test("GET /api/usage and PUT /api/limits", async () => {
  const { status, body } = await getJson<UsageStatus>("/api/usage");
  assert.equal(status, 200);
  assert.equal(body.windowUsed, 115); // input + cacheCreation + output
  assert.equal(body.weekUsed, 115);
  assert.match(body.countingRule, /cacheCreation/);
  const put = await fetch(base + "/api/limits", { method: "PUT", body: JSON.stringify({ weeklyTokens: 1000 }), headers: { "content-type": "application/json" } });
  assert.equal(put.status, 200);
  assert.equal(((await put.json()) as UsageStatus).config.weeklyTokens, 1000);
  const bad = await fetch(base + "/api/limits", { method: "PUT", body: JSON.stringify({ weekStartsOn: 9 }) });
  assert.equal(bad.status, 400);
});

test("static fallback when UI not built, and traversal blocked", async () => {
  const r = await fetch(base + "/some/route");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /UI not built/);
  assert.equal((await fetch(base + "/api/unknown")).status, 404);
});

test("static files: content types, SPA fallback, traversal blocked", async () => {
  const web = join(root, "web");
  await mkdir(join(web, "assets"), { recursive: true });
  await writeFile(join(web, "index.html"), "<!doctype html><title>ui</title>");
  await writeFile(join(web, "assets", "app.js"), "console.log(1)");
  await writeFile(join(root, "secret.txt"), "secret");
  const s2 = await startServer({ projectsDir: join(root, "projects"), port: 0, defaultProject: null, configDir: join(root, "cfg"), webRoot: web });
  try {
    const js = await fetch(s2.url + "/assets/app.js");
    assert.equal(js.status, 200);
    assert.match(String(js.headers.get("content-type")), /text\/javascript/);
    const spa = await fetch(s2.url + "/sessions/abc");
    assert.match(await spa.text(), /<title>ui<\/title>/);
    assert.equal((await fetch(s2.url + "/assets/missing.js")).status, 404);
    const trav = await fetch(s2.url + "/..%2f..%2fsecret.txt");
    assert.ok(trav.status === 403 || trav.status === 404, `traversal status ${trav.status}`);
    assert.doesNotMatch(await trav.text(), /secret/);
  } finally {
    await s2.close();
  }
});

test("SSE: hello, then session-updated after append", async () => {
  const events: LiveEvent[] = [];
  let resolveUpdated!: () => void;
  const updated = new Promise<void>((r) => { resolveUpdated = r; });
  let resolveHello!: () => void;
  const hello = new Promise<void>((r) => { resolveHello = r; });
  const req = get(base + "/api/events", (res) => {
    assert.match(String(res.headers["content-type"]), /text\/event-stream/);
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
        if (!data) continue;
        const e = JSON.parse(data) as LiveEvent;
        events.push(e);
        if (e.type === "hello") resolveHello();
        if (e.type === "session-updated" && e.sessionId === SID) resolveUpdated();
      }
    });
  });
  try {
    await hello;
    assert.deepEqual(events[0], { type: "hello", defaultProject: `dir:${PROJECT}` }); // Project.id, not the raw folder
    await appendFile(join(root, "projects", PROJECT, `${SID}.jsonl`), line(assistant("msg_2", new Date().toISOString())));
    await Promise.race([updated, new Promise((_, rej) => setTimeout(() => rej(new Error(`no session-updated; got ${JSON.stringify(events)}`)), 8000))]);
    const { body } = await getJson<SessionDetail>(`/api/sessions/${SID}`);
    assert.equal(body.llm.length, 2);
  } finally {
    req.destroy();
  }
});

test("usage blocks: floored to hour, new block after expiry", () => {
  const h = 3_600_000;
  const t0 = Date.UTC(2026, 0, 5, 10, 30); // 10:30 -> block 10:00-15:00
  const pts = [{ t: t0, tokens: 5 }, { t: t0 + 4 * h, tokens: 7 }, { t: t0 + 5 * h, tokens: 11 }]; // 15:30 -> new block 15:00
  const s = computeUsage(pts, DEFAULT_LIMITS, new Date(t0 + 5 * h + 60_000));
  assert.equal(s.windowUsed, 11);
  assert.equal(s.windowStartedAt, new Date(Date.UTC(2026, 0, 5, 15)).toISOString());
  assert.equal(s.windowResetsAt, new Date(Date.UTC(2026, 0, 5, 20)).toISOString());
  const idle = computeUsage(pts, DEFAULT_LIMITS, new Date(t0 + 20 * h));
  assert.equal(idle.windowUsed, 0);
  assert.equal(idle.windowStartedAt, null);
});

test("encodeProjectDir matches Claude Code folder naming", () => {
  assert.equal(encodeProjectDir("z:\\Projects\\claude-tracker"), "z--Projects-claude-tracker");
  assert.equal(encodeProjectDir("/home/u/my.app"), "-home-u-my-app");
});

test("GET /api/insights", async () => {
  const { status, body } = await getJson<Insights>("/api/insights?days=7");
  assert.equal(status, 200);
  assert.equal(body.scope.days, 7);
  assert.equal(body.scope.sessions, 1);
  assert.equal(body.totals.prompts, 1);
  assert.equal(body.hourOfWeek.length, 168);
  assert.ok(Array.isArray(body.recommendations));
  const scoped = await getJson<Insights>(`/api/insights?project=${PROJECT}`);
  assert.equal(scoped.body.scope.days, 30);
  assert.equal(scoped.body.scope.project, PROJECT);
  const none = await getJson<Insights>("/api/insights?project=nope");
  assert.equal(none.body.scope.sessions, 0);
  assert.equal((await getJson("/api/insights?days=abc")).status, 400);
});
