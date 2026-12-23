import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmCall, SessionDetail, ToolCall } from "../shared/types.ts";
import { parseSession } from "../parser/index.ts";
import { analyze } from "./index.ts";

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "parser", "fixtures", "proj-a", "sess-1.jsonl");

function call(id: string, sec: number, ctx: number, out: number, toolUseIds: string[], agentId: string | null = null): LlmCall {
  return {
    id, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString(), model: "m", agentId,
    usage: { input: 0, cacheCreation: 0, cacheRead: ctx, output: out }, contextTokens: ctx, stopReason: null, toolUseIds,
  };
}
function tool(id: string, sec: number, name: string, inputKey: string, isError = false, resultChars = 10, agentId: string | null = null): ToolCall {
  return {
    id, name, agentId, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString(), inputSummary: inputKey, inputKey,
    resultTimestamp: null, durationMs: null, isError, resultChars, attributedTokens: 0, subagentId: null,
  };
}
function detail(llm: LlmCall[], tools: ToolCall[], extra: Partial<SessionDetail> = {}): SessionDetail {
  const total = llm.reduce((s, c) => s + c.contextTokens + c.usage.output, 0);
  return {
    sessionId: "s", projectDir: "p", cwd: null, title: "t", startedAt: null, endedAt: null, models: [],
    usage: { input: 0, cacheCreation: 0, cacheRead: total, output: 0 }, totalTokens: total,
    llmCalls: llm.length, toolCalls: tools.length, subagents: 0, peakContextTokens: 0, isLive: false, version: null,
    llm, tools, agents: [], compactions: [], findings: [], toolStats: [], turns: [], ...extra,
  };
}

test("fixture session: expected findings in priority order", async () => {
  const d = await parseSession(MAIN, "proj-a");
  const f = d.findings;
  const kinds = f.map((x) => x.kind);
  // ordering: expensive < context-bloat < retry-loop
  assert.deepEqual([...kinds].sort((a, b) => ["expensive", "context-bloat", "retry-loop"].indexOf(a) - ["expensive", "context-bloat", "retry-loop"].indexOf(b)), kinds);

  const readExp = f.find((x) => x.kind === "expensive" && x.title.includes("'Read'"));
  assert.ok(readExp, "Read flagged as expensive");
  assert.equal(readExp.severity, "high"); // 30k growth carried over 5 calls ≈ 57% of 265k
  assert.match(readExp.suggestion, /Grep|offset\/limit/);
  assert.deepEqual(readExp.refs, ["toolu_r1"]);

  const subExp = f.find((x) => x.kind === "expensive" && x.title.startsWith("Subagent 'Explore'"));
  assert.ok(subExp);
  assert.equal(subExp.severity, "warn"); // 101710 / 264900 = 38%
  assert.match(subExp.title, /38%/);
  assert.ok(subExp.refs.includes("ab1"));

  const jump = f.find((x) => x.kind === "context-bloat" && x.title.startsWith("Read result added 30k"));
  assert.ok(jump);
  assert.equal(jump.severity, "warn");
  assert.ok(jump.refs.includes("toolu_r1"));

  const comp = f.find((x) => x.kind === "context-bloat" && x.title.includes("compacted 1 time"));
  assert.ok(comp);
  assert.equal(comp.severity, "info");
  assert.match(comp.detail, /160k/);

  const repeat = f.find((x) => x.kind === "retry-loop" && x.title.includes("identical input"));
  assert.ok(repeat);
  assert.equal(repeat.severity, "warn");
  assert.deepEqual(repeat.refs, ["toolu_b1", "toolu_b2", "toolu_b3"]);

  const errRun = f.find((x) => x.kind === "retry-loop" && x.title.includes("consecutive Bash errors"));
  assert.ok(errRun);
  assert.equal(errRun.refs.length, 3);
});

test("always reports the #1 consumer as info when below thresholds", () => {
  const llm = [call("c1", 1, 100_000, 10, ["t1"]), call("c2", 2, 101_000, 10, [])];
  const tools = [tool("t1", 1, "Grep", "k1")];
  const f = analyze(detail(llm, tools));
  const exp = f.filter((x) => x.kind === "expensive");
  assert.equal(exp.length, 1);
  assert.equal(exp[0].severity, "info");
  assert.match(exp[0].title, /Grep/);
});

test("context near limit is flagged high above 180k", () => {
  const llm = [call("c1", 1, 120_000, 10, []), call("c2", 2, 190_000, 10, [])];
  const f = analyze(detail(llm, []));
  const near = f.find((x) => x.title.startsWith("Main context reached"));
  assert.ok(near);
  assert.equal(near.severity, "high");
  const jump = f.find((x) => x.title.startsWith("Context grew by 70k"));
  assert.ok(jump, "jump without a tool culprit is still reported");
  assert.equal(jump.severity, "high");
});

test("context thresholds scale with a 1M window", () => {
  const peakFinding = (ctx: number, model = "m") => {
    const llm = [call("c1", 1, 100_000, 10, []), call("c2", 2, ctx, 10, [])];
    for (const c of llm) c.model = model;
    return analyze(detail(llm, [])).find((x) => x.title.startsWith("Main context reached"));
  };
  // >200k observed => 1M window: 300k is fine, 650k warn, 850k high
  assert.equal(peakFinding(300_000), undefined);
  assert.equal(peakFinding(650_000)?.severity, "warn");
  assert.equal(peakFinding(850_000)?.severity, "high");
  assert.match(peakFinding(850_000)!.title, /85% of 1\.0M/);
  // "[1m]" model id => 1M window even below 200k
  assert.equal(peakFinding(190_000, "claude-opus-4-7[1m]"), undefined);
  // 200k window keeps the old thresholds
  assert.equal(peakFinding(160_000)?.severity, "warn");
});

test("repeats separated by an edit or far apart are not retry loops", () => {
  const tools = [
    tool("a1", 1, "Bash", "test"),
    tool("e1", 2, "Edit", "edit"),
    tool("a2", 3, "Bash", "test"),
    tool("e2", 4, "Edit", "edit2"),
    tool("a3", 5, "Bash", "test"),
  ];
  for (let i = 0; i < 12; i++) tools.push(tool(`r${i}`, 6 + i, "Read", `file${i}`));
  tools.push(tool("a4", 30, "Bash", "test"));
  const f = analyze(detail([call("c", 1, 1000, 1, [])], tools));
  assert.equal(f.filter((x) => x.kind === "retry-loop").length, 0);
});

test("retry loops are per agent and screenshots are ignored", () => {
  const tools = [
    tool("x1", 1, "Bash", "k", false, 10, "agentA"),
    tool("x2", 2, "Bash", "k", false, 10, "agentB"),
    tool("x3", 3, "Bash", "k", false, 10, "agentA"),
    tool("s1", 4, "mcp__chrome__computer", '{"action":"screenshot"}'),
    tool("s2", 5, "mcp__chrome__computer", '{"action":"screenshot"}'),
    tool("s3", 6, "mcp__chrome__computer", '{"action":"screenshot"}'),
  ];
  const f = analyze(detail([call("c", 1, 1000, 1, [])], tools));
  assert.equal(f.filter((x) => x.kind === "retry-loop").length, 0);
});

test("5 identical failing calls are high severity", () => {
  const tools = [1, 2, 3, 4, 5].map((i) => tool(`t${i}`, i, "WebFetch", "same", true));
  const f = analyze(detail([call("c", 1, 1000, 1, [])], tools));
  const loops = f.filter((x) => x.kind === "retry-loop");
  assert.equal(loops.length, 2);
  assert.ok(loops.every((x) => x.severity === "high"));
  assert.match(loops[0].suggestion, /error/i);
});

test("no tokens means no findings", () => {
  assert.deepEqual(analyze(detail([], [])), []);
});
