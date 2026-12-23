import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSession } from "./index.ts";

type Json = Record<string, any>;

const T = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const base = { sessionId: "s", cwd: "/w", version: "2.1.0", isSidechain: false };
const usage = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 };
const prompt = (s: number, text: string) => ({ ...base, type: "user", timestamp: T(s), message: { role: "user", content: text } });
const result = (s: number, id: string, content = "ok") => ({
  ...base, type: "user", timestamp: T(s),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const asst = (s: number, id: string, content: Json[], stop: string | null) => ({
  ...base, type: "assistant", timestamp: T(s),
  message: { model: "claude-test-1", id, role: "assistant", content, stop_reason: stop, usage },
});
const use = (id: string, name: string, input: Json) => ({ type: "tool_use", id, name, input });
const text = (t: string) => ({ type: "text", text: t });

interface Sub { agentId: string; meta: Json; lines: Json[] }

/** Write a session into a fresh temp dir (mtime = now, so it is live) and parse it. */
async function live(lines: Json[], subs: Sub[] = []) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ct-activity-"));
  try {
    const dir = path.join(tmp, "proj");
    await mkdir(path.join(dir, "s", "subagents"), { recursive: true });
    const main = path.join(dir, "s.jsonl");
    await writeFile(main, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    for (const sub of subs) {
      const p = path.join(dir, "s", "subagents", `agent-${sub.agentId}`);
      const sl = sub.lines.map((l) => JSON.stringify({ ...l, isSidechain: true, agentId: sub.agentId }));
      await writeFile(p + ".jsonl", sl.join("\n") + "\n");
      await writeFile(p + ".meta.json", JSON.stringify(sub.meta));
    }
    const d = await parseSession(main, "proj");
    assert.equal(d.isLive, true);
    assert.ok(d.activity);
    return d.activity;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

test("activity: prompt just sent -> thinking", async () => {
  const a = await live([prompt(0, "run the tests")]);
  assert.equal(a.state, "thinking");
  assert.equal(a.since, T(0));
  assert.equal(a.turnIndex, 0);
  assert.equal(a.turnTokens, 0);
  assert.deepEqual(a.runningTools, []);
});

test("activity: unresolved tool_use -> tool with label/detail", async () => {
  const a = await live([prompt(0, "run the tests"), asst(1, "m1", [text("ok"), use("b1", "Bash", { command: "npm test" })], "tool_use")]);
  assert.equal(a.state, "tool");
  assert.equal(a.label, "Bash");
  assert.equal(a.detail, "npm test");
  assert.equal(a.agentId, null);
  assert.equal(a.since, T(1));
  assert.equal(a.turnToolCalls, 1);
  assert.equal(a.turnTokens, 115);
  assert.deepEqual(a.runningTools, [{ id: "b1", name: "Bash", inputSummary: "npm test", since: T(1), agentId: null }]);
});

test("activity: parallel tools, one done -> still tool; all done -> thinking", async () => {
  const lines = [
    prompt(0, "look around"),
    asst(1, "m1", [use("r1", "Read", { file_path: "/w/a.ts" }), use("r2", "Read", { file_path: "/w/b.ts" })], "tool_use"),
    result(2, "r1"),
  ];
  const a = await live(lines);
  assert.equal(a.state, "tool");
  assert.equal(a.detail, "/w/b.ts");
  assert.deepEqual(a.runningTools.map((t) => t.id), ["r2"]);

  const b = await live([...lines, result(3, "r2")]);
  assert.equal(b.state, "thinking");
  assert.equal(b.since, T(3));
  assert.deepEqual(b.runningTools, []);
});

test("activity: end_turn -> waiting-user; other stop reasons -> idle", async () => {
  const a = await live([prompt(0, "hi"), asst(4, "m1", [text("Done.")], "end_turn")]);
  assert.equal(a.state, "waiting-user");
  assert.equal(a.since, T(4));
  assert.equal(a.label, null);

  const b = await live([prompt(0, "hi"), asst(4, "m1", [text("cut")], "max_tokens")]);
  assert.equal(b.state, "idle");
  assert.equal(b.since, T(4));
});

test("activity: assistant line still streaming (no stop_reason) -> thinking since the input", async () => {
  const a = await live([prompt(0, "hi"), asst(2, "m1", [{ type: "thinking", thinking: "" }], null)]);
  assert.equal(a.state, "thinking");
  assert.equal(a.since, T(0));
});

test("activity: interrupt or new prompt makes unresolved tools stale", async () => {
  const pending = [prompt(0, "run it"), asst(1, "m1", [use("b1", "Bash", { command: "sleep 100" })], "tool_use")];
  const a = await live([...pending, prompt(5, "[Request interrupted by user for tool use]")]);
  assert.equal(a.state, "idle");
  assert.equal(a.since, T(5));
  assert.deepEqual(a.runningTools, []);

  const b = await live([...pending, prompt(6, "never mind, do X")]);
  assert.equal(b.state, "thinking");
  assert.equal(b.turnIndex, 1);
  assert.deepEqual(b.runningTools, []);

  // a local slash command finishing doesn't start generation
  const c = await live([prompt(0, "<command-name>/model</command-name>"), prompt(1, "<local-command-stdout>Set model</local-command-stdout>")]);
  assert.equal(c.state, "idle");
});

test("activity: running Agent tool -> subagent with its current tool as detail", async () => {
  const a = await live(
    [prompt(0, "find the bug"), asst(1, "m1", [use("ag", "Agent", { description: "Find bug", prompt: "..." })], "tool_use")],
    [{
      agentId: "x1",
      meta: { agentType: "Explore", description: "Find bug", toolUseId: "ag" },
      lines: [
        { ...prompt(2, "Find the bug") },
        asst(3, "s1", [use("g1", "Grep", { pattern: "bug", path: "/w" })], "tool_use"),
      ],
    }],
  );
  assert.equal(a.state, "subagent");
  assert.equal(a.label, "Explore");
  assert.equal(a.detail, "Grep: bug in /w");
  assert.equal(a.agentId, "x1");
  assert.equal(a.since, T(1));
  assert.equal(a.turnTokens, 230); // main + subagent call
  assert.deepEqual(a.runningTools.map((t) => [t.id, t.agentId]), [["ag", null], ["g1", "x1"]]);
});

test("activity: background subagent still working after main turn ended -> subagent", async () => {
  const a = await live(
    [
      prompt(0, "audit in background"),
      asst(1, "m1", [use("ag", "Agent", { description: "Audit", run_in_background: true })], "tool_use"),
      result(2, "ag", "Async agent launched"),
      asst(3, "m2", [text("Started.")], "end_turn"),
    ],
    [{
      agentId: "x2",
      meta: { agentType: "general-purpose", description: "Audit", toolUseId: "ag" },
      lines: [prompt(2, "Audit"), asst(4, "s1", [use("r1", "Read", { file_path: "/w/x.ts" })], "tool_use")],
    }],
  );
  assert.equal(a.state, "subagent");
  assert.equal(a.label, "general-purpose");
  assert.equal(a.detail, "Read: /w/x.ts");
  assert.equal(a.agentId, "x2");
  assert.equal(a.since, T(2));
});
