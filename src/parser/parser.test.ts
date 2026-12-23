import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listSessionFiles, parseSession, summarize } from "./index.ts";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const MAIN = path.join(FIXTURES, "proj-a", "sess-1.jsonl");

test("parses main session with dedup, tools, subagent and compaction", async () => {
  const d = await parseSession(MAIN, "proj-a");

  assert.equal(d.sessionId, "sess-1");
  assert.equal(d.projectDir, "proj-a");
  assert.equal(d.cwd, "/work/app");
  assert.equal(d.version, "2.1.0");
  assert.equal(d.title, "Fix the bug in app.ts"); // caveat string skipped
  assert.equal(d.startedAt, "2026-01-01T10:00:00.000Z");
  assert.equal(d.endedAt, "2026-01-01T10:00:32.000Z");

  // 6 main + 2 subagent calls; msg_1 and msg_s1 were split over 2 lines each
  assert.equal(d.llmCalls, 8);
  assert.equal(d.llm.length, 8);
  const m1 = d.llm.find((c) => c.id === "msg_1")!;
  assert.equal(m1.timestamp, "2026-01-01T10:00:01.000Z");
  assert.equal(m1.stopReason, "tool_use");
  assert.deepEqual(m1.toolUseIds, ["toolu_r1"]);
  assert.equal(m1.contextTokens, 1010);
  assert.equal(m1.agentId, null);

  // usage counted once per message.id; session = main + subagent
  assert.deepEqual(d.usage, { input: 70, cacheCreation: 85500, cacheRead: 178000, output: 1330 });
  assert.equal(d.totalTokens, 264900);
  assert.equal(d.peakContextTokens, 34510);
  assert.deepEqual(d.models, ["claude-test-1"]);

  // tools
  assert.equal(d.toolCalls, 6);
  const read = d.tools.find((t) => t.id === "toolu_r1")!;
  assert.equal(read.name, "Read");
  assert.equal(read.inputSummary, "/work/app/app.ts");
  assert.equal(read.timestamp, "2026-01-01T10:00:02.000Z");
  assert.equal(read.resultTimestamp, "2026-01-01T10:00:05.000Z");
  assert.equal(read.durationMs, 3000);
  assert.equal(read.resultChars, 4000); // includes an unescaped U+2028 (must not split the line)
  assert.equal(read.isError, false);
  assert.equal(read.attributedTokens, 100 + 30000); // output + next-call context growth

  const bash = d.tools.filter((t) => t.name === "Bash");
  assert.equal(bash.length, 3);
  assert.ok(bash.every((t) => t.isError));
  assert.equal(new Set(bash.map((t) => t.inputKey)).size, 1); // key order independent
  assert.equal(bash[0].attributedTokens, 550);

  // subagent linkage
  assert.equal(d.subagents, 1);
  const a = d.agents[0];
  assert.equal(a.agentId, "ab1");
  assert.equal(a.agentType, "Explore");
  assert.equal(a.description, "Find bug");
  assert.equal(a.model, "claude-haiku-test");
  assert.equal(a.parentToolUseId, "toolu_ag1");
  assert.equal(a.llmCalls, 2);
  assert.equal(a.toolCalls, 1);
  assert.deepEqual(a.usage, { input: 10, cacheCreation: 51000, cacheRead: 50000, output: 700 });
  assert.equal(a.totalTokens, 101710);
  assert.equal(a.startedAt, "2026-01-01T10:00:13.000Z");
  assert.equal(a.endedAt, "2026-01-01T10:00:17.000Z");
  const spawn = d.tools.find((t) => t.id === "toolu_ag1")!;
  assert.equal(spawn.subagentId, "ab1");
  const grep = d.tools.find((t) => t.id === "toolu_s1")!;
  assert.equal(grep.agentId, "ab1");
  assert.equal(grep.inputSummary, "bug in /work/app");
  assert.equal(grep.attributedTokens, 500 + 1000);

  // compaction
  assert.deepEqual(d.compactions, [{ timestamp: "2026-01-01T10:00:31.000Z", preTokens: 160000 }]);

  // toolStats sorted by attributedTokens desc
  assert.equal(d.toolStats[0].name, "Read");
  const bs = d.toolStats.find((s) => s.name === "Bash")!;
  assert.deepEqual(bs, { name: "Bash", calls: 3, errors: 3, attributedTokens: 1650, resultChars: 54 });

  // sorted by timestamp
  for (let i = 1; i < d.llm.length; i++) assert.ok(d.llm[i - 1].timestamp <= d.llm[i].timestamp);
  for (let i = 1; i < d.tools.length; i++) assert.ok(d.tools[i - 1].timestamp <= d.tools[i].timestamp);

  // findings were computed
  assert.ok(d.findings.length > 0);

  // Claude Code's own accounting: the LAST cost-state line wins
  const { windowStart, windowEnd, parsedInWindow, ...rest } = d.reported!;
  assert.deepEqual(rest, {
    totalCostUSD: 1.25,
    byModel: [
      { model: "claude-test-1", input: 60, output: 630, cacheRead: 128000, cacheCreation: 34500 },
      { model: "claude-haiku-test", input: 10, output: 700, cacheRead: 50000, cacheCreation: 51000 },
    ],
  });
  // No startTime in the fixture: window is open-ended at the start, ends at the cost-state line.
  assert.equal(windowStart, null);
  assert.ok(windowEnd);
  assert.ok(parsedInWindow > 0);

  // summary carries no detail fields
  const s = summarize(d);
  assert.equal(s.totalTokens, d.totalTokens);
  assert.deepEqual(s.reported, d.reported);
  assert.equal(s.activity, d.activity);
  assert.equal((s as any).llm, undefined);
});

test("empty / malformed-only session does not throw", async () => {
  const d = await parseSession(path.join(FIXTURES, "proj-a", "sess-empty.jsonl"), "proj-a");
  assert.equal(d.llmCalls, 0);
  assert.equal(d.totalTokens, 0);
  assert.equal(d.title, "(untitled session)");
  assert.deepEqual(d.findings, []);
  assert.equal(d.reported, null);
});

test("missing file does not throw", async () => {
  const d = await parseSession(path.join(FIXTURES, "nope", "missing.jsonl"), "nope");
  assert.equal(d.llmCalls, 0);
  assert.equal(d.isLive, false);
});

test("isLive follows main/subagent mtimes; listSessionFiles finds sessions", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ct-parser-"));
  try {
    await cp(FIXTURES, tmp, { recursive: true });
    const main = path.join(tmp, "proj-a", "sess-1.jsonl");
    const sub = path.join(tmp, "proj-a", "sess-1", "subagents", "agent-ab1.jsonl");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(main, old, old);
    await utimes(sub, old, old);
    const cold = await parseSession(main, "proj-a");
    assert.equal(cold.isLive, false);
    assert.equal(cold.activity, null);

    const now = new Date();
    await utimes(sub, now, now); // only the subagent is being written
    const hot = await parseSession(main, "proj-a");
    assert.equal(hot.isLive, true);
    // last main-thread line is msg_6 (end_turn); every tool has its result
    assert.equal(hot.activity?.state, "waiting-user");
    assert.equal(hot.activity?.since, "2026-01-01T10:00:32.000Z");
    assert.deepEqual(hot.activity?.runningTools, []);
    assert.equal(hot.activity?.turnIndex, 0);
    assert.equal(hot.activity?.turnToolCalls, 6);

    const list = await listSessionFiles(tmp);
    assert.deepEqual(list.map((x) => x.sessionId).sort(), ["sess-1", "sess-empty"]);
    const s1 = list.find((x) => x.sessionId === "sess-1")!;
    assert.equal(s1.projectDir, "proj-a");
    assert.equal(s1.file, main);
    assert.ok(Math.abs(s1.mtimeMs - now.getTime()) < 2000);
    assert.deepEqual(await listSessionFiles(path.join(tmp, "does-not-exist")), []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
