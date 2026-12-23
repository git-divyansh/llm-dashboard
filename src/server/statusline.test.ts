import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { computeUsage, DEFAULT_LIMITS, loadPlanLimits, planFromSnapshot, STATUSLINE_FILE } from "./limits.ts";
import { buildSnapshot, formatLine, handleStatusline, setupStatuslineText, statuslineCommand } from "./statusline.ts";

const NOW = new Date("2026-12-22T10:00:00Z");
const sec = (iso: string) => Date.parse(iso) / 1000;
const INPUT = {
  session_id: "abc",
  model: { id: "claude-opus-5-5", display_name: "Opus" },
  workspace: { current_dir: "/home/u/app" },
  context_window: { used_percentage: 63.4 },
  rate_limits: {
    five_hour: { used_percentage: 42.2, resets_at: sec("2026-12-22T12:10:00Z") },
    seven_day: { used_percentage: 18, resets_at: sec("2026-12-25T00:00:00Z") },
  },
};
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "llm-dashboard-sl-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const noChain = { LLM_DASHBOARD_CHAIN: "" } as NodeJS.ProcessEnv;

test("buildSnapshot converts rate_limits and formatLine prints one short line", () => {
  const s = buildSnapshot(INPUT, null, NOW);
  assert.deepEqual(s.fiveHour, { usedPercentage: 42.2, resetsAt: "2026-12-22T12:10:00.000Z" });
  assert.equal(s.sevenDay?.resetsAt, "2026-12-25T00:00:00.000Z");
  assert.equal(s.planCapturedAt, NOW.toISOString());
  assert.equal(s.session.model, "Opus");
  assert.equal(formatLine(s, NOW), "5h 42% (2h10m) · 7d 18% · ctx 63%");
});

test("input without rate_limits keeps the previous plan data; passed windows are hidden", () => {
  const first = buildSnapshot(INPUT, null, NOW);
  const later = new Date(NOW.getTime() + 60_000);
  const s = buildSnapshot({ session_id: "other", context_window: { used_percentage: 5 } }, first, later);
  assert.equal(s.planCapturedAt, first.planCapturedAt);
  assert.deepEqual(s.fiveHour, first.fiveHour);
  assert.equal(s.session.id, "other");
  assert.equal(formatLine(s, new Date("2026-12-22T13:00:00Z")), "7d 18% · ctx 5%");
  assert.equal(formatLine(buildSnapshot({}, null, NOW), NOW), "llm-dashboard");
});

test("handleStatusline writes statusline.json that loadPlanLimits reads, with staleness", async () => {
  const dir = tmp();
  const out = handleStatusline(JSON.stringify(INPUT), { configDir: dir, env: noChain, now: NOW });
  assert.equal(out, "5h 42% (2h10m) · 7d 18% · ctx 63%");
  assert.ok(!out.includes("\n"));
  assert.deepEqual(readdirSync(dir), [STATUSLINE_FILE]); // temp file renamed away
  const file = join(dir, STATUSLINE_FILE);
  const plan = await loadPlanLimits(file, new Date(NOW.getTime() + 5 * 60_000));
  assert.equal(plan?.fiveHour?.usedPercentage, 42.2);
  assert.equal(plan?.stale, false);
  assert.equal((await loadPlanLimits(file, new Date(NOW.getTime() + 11 * 60_000)))?.stale, true);
  assert.equal(planFromSnapshot(JSON.parse(readFileSync(file, "utf8")), new Date("2026-12-22T12:11:00Z"))?.stale, true);
  assert.equal(await loadPlanLimits(join(dir, "missing.json")), null);
  const usage = computeUsage([], DEFAULT_LIMITS, NOW, plan);
  assert.equal(usage.plan?.sevenDay?.usedPercentage, 18);
  assert.equal(computeUsage([], DEFAULT_LIMITS, NOW).plan, null);
});

test("bad input never throws and still prints one line", () => {
  const dir = tmp();
  assert.equal(handleStatusline("not json", { configDir: dir, env: noChain, now: NOW }), "llm-dashboard");
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, STATUSLINE_FILE), "{broken");
  assert.equal(handleStatusline("{}", { configDir: dir, env: noChain, now: NOW }), "llm-dashboard");
  assert.equal(planFromSnapshot({ planCapturedAt: "x", fiveHour: { usedPercentage: 1, resetsAt: "y" } }), null);
  assert.equal(handleStatusline("{}", { configDir: join(dir, STATUSLINE_FILE, "nope"), env: noChain, now: NOW }), "llm-dashboard");
});

test("LLM_DASHBOARD_CHAIN runs the previous command with the same stdin; falls back on failure", () => {
  const dir = tmp();
  const echo = `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log('old:'+JSON.parse(s).session_id))"`;
  const env = { ...process.env, LLM_DASHBOARD_CHAIN: echo, LLM_DASHBOARD_CHAINED: "" };
  assert.equal(handleStatusline(JSON.stringify(INPUT), { configDir: dir, env, now: NOW }), "old:abc");
  assert.ok(readFileSync(join(dir, STATUSLINE_FILE), "utf8").includes("42.2")); // snapshot still saved
  const failing = { ...process.env, LLM_DASHBOARD_CHAIN: `node -e "process.exit(3)"`, LLM_DASHBOARD_CHAINED: "" };
  assert.match(handleStatusline(JSON.stringify(INPUT), { configDir: dir, env: failing, now: NOW }), /^5h 42%/);
  const guarded = { ...env, LLM_DASHBOARD_CHAINED: "1" };
  assert.match(handleStatusline(JSON.stringify(INPUT), { configDir: dir, env: guarded, now: NOW }), /^5h 42%/);
});

test("llm-dashboard statusline end to end: reads stdin, prints exactly one line", () => {
  const dir = tmp();
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const soon = (h: number) => Math.round(Date.now() / 1000) + h * 3600;
  const input = { ...INPUT, rate_limits: { five_hour: { used_percentage: 42, resets_at: soon(2) }, seven_day: { used_percentage: 18, resets_at: soon(50) } } };
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "statusline"], {
    input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, USERPROFILE: dir, HOME: dir, LLM_DASHBOARD_CHAIN: "" }, timeout: 10_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n").filter(Boolean).length, 1);
  assert.match(r.stdout, /^5h 42% \(\d+h\d+m\) · 7d 18% · ctx 63%\n$/);
  assert.ok(readFileSync(join(dir, ".llm-dashboard", STATUSLINE_FILE), "utf8").includes('"planCapturedAt"'));
});

test("setup-statusline prints a snippet and chain instructions without touching settings", () => {
  assert.equal(statuslineCommand("C:\\Program Files\\x\\cli.js"), 'node "C:/Program Files/x/cli.js" statusline');
  assert.equal(statuslineCommand("/a/src/server/cli.ts"), "node --experimental-strip-types --no-warnings /a/src/server/cli.ts statusline");
  const dir = tmp();
  const settings = join(dir, "settings.json");
  const before = JSON.stringify({ statusLine: { type: "command", command: "bash ~/.claude/sl.sh" } });
  writeFileSync(settings, before);
  const text = setupStatuslineText("/opt/llm-dashboard/dist/server/cli.js", { CLAUDE_CONFIG_DIR: dir });
  assert.match(text, /"command": "node \/opt\/llm-dashboard\/dist\/server\/cli.js statusline"/);
  assert.match(text, /"LLM_DASHBOARD_CHAIN": "bash ~\/.claude\/sl.sh"/);
  assert.match(text, /not sent to the\s+model/);
  assert.equal(readFileSync(settings, "utf8"), before);
  writeFileSync(settings, JSON.stringify({ statusLine: { command: "node /opt/llm-dashboard/dist/server/cli.js statusline" } }));
  assert.match(setupStatuslineText("/opt/llm-dashboard/dist/server/cli.js", { CLAUDE_CONFIG_DIR: dir }), /already runs llm-dashboard/);
});
