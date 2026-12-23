import { test } from "node:test";
import assert from "node:assert/strict";
import type { LlmCall, SessionDetail, Subagent, ToolCall, Turn } from "../shared/types.ts";
import { computeFacts, computeInsights } from "./insights.ts";

const NOW = new Date("2026-03-01T12:00:00.000Z");
const T0 = Date.parse("2026-02-20T09:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

interface CallOpts { ctx?: number; write?: number; out?: number; model?: string; agentId?: string | null; tools?: string[] }
function call(id: string, min: number, o: CallOpts = {}): LlmCall {
  const ctx = o.ctx ?? 20_000, write = o.write ?? 500;
  return {
    id, timestamp: at(min), model: o.model ?? "claude-sonnet", agentId: o.agentId ?? null,
    usage: { input: 0, cacheCreation: write, cacheRead: ctx - write, output: o.out ?? 100 },
    contextTokens: ctx, stopReason: null, toolUseIds: o.tools ?? [],
  };
}
function tool(id: string, min: number, name: string, o: Partial<ToolCall> = {}): ToolCall {
  return {
    id, name, agentId: null, timestamp: at(min), inputSummary: `${name} ${id}`, inputKey: id, resultTimestamp: null,
    durationMs: null, isError: false, resultChars: 500, attributedTokens: 200, subagentId: null, ...o,
  };
}
function turn(index: number, min: number, o: Partial<Turn> = {}): Turn {
  return {
    index, timestamp: at(min), promptChars: 120, promptPreview: "p", isCorrection: false, hasFileRefs: false,
    llmCalls: 1, toolCalls: 1, subagents: 0, weightedTokens: 1000, totalTokens: 20_000, contextStart: 20_000,
    contextEnd: 20_000, durationMs: 1000, errors: 0, ...o,
  };
}
function agent(agentId: string, min: number, o: Partial<Subagent> = {}): Subagent {
  return {
    agentId, agentType: "Explore", description: "", model: null, parentToolUseId: null, startedAt: at(min), endedAt: at(min + 1),
    usage: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 }, totalTokens: 0, llmCalls: 1, toolCalls: 1, ...o,
  };
}
function session(id: string, parts: Partial<SessionDetail>): SessionDetail {
  const llm = parts.llm ?? [];
  const usage = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 };
  for (const c of llm) { usage.cacheCreation += c.usage.cacheCreation; usage.cacheRead += c.usage.cacheRead; usage.output += c.usage.output; }
  return {
    sessionId: id, projectDir: parts.projectDir ?? "proj", cwd: null, title: id, startedAt: llm[0]?.timestamp ?? null,
    endedAt: llm[llm.length - 1]?.timestamp ?? null, models: [...new Set(llm.map((c) => c.model))], usage,
    totalTokens: usage.cacheCreation + usage.cacheRead + usage.output, llmCalls: llm.length, toolCalls: parts.tools?.length ?? 0,
    subagents: parts.agents?.length ?? 0, peakContextTokens: 0, isLive: false, version: null,
    llm, tools: [], agents: [], compactions: [], findings: [], toolStats: [], turns: [], ...parts,
  };
}
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

test("aggregates totals, cache, models, tools, prompts and respects the window", () => {
  const s1 = session("s1", {
    llm: [call("a", 0, { write: 20_000 }), call("b", 1, { tools: ["t1"] }), call("c", 2, { model: "claude-opus", agentId: "ag" })],
    tools: [tool("t1", 1, "Read", { resultChars: 1000, attributedTokens: 300 }), tool("t2", 2, "Read", { resultChars: 3000, isError: true, attributedTokens: 100, agentId: "ag" })],
    turns: [turn(0, 0, { promptChars: 50 }), turn(1, 1.5, { promptChars: 500, isCorrection: true, hasFileRefs: true })],
    agents: [agent("ag", 2, { totalTokens: 20_100, toolCalls: 1 })],
  });
  s1.tools.push(tool("spawn", 1.8, "Agent", { subagentId: "ag", resultChars: 4000 }));
  const old = session("old", { llm: [call("z", -60 * 24 * 40)], turns: [turn(0, -60 * 24 * 40)] }); // 40 days before T0
  const other = session("o", { projectDir: "other", llm: [call("q", 5)] });

  const ins = computeInsights([s1, old, other], { project: "PROJ", days: 30, now: NOW });
  assert.equal(ins.scope.sessions, 1);
  assert.equal(ins.scope.project, "PROJ");
  assert.equal(ins.totals.llmCalls, 3);
  assert.equal(ins.totals.prompts, 2);
  assert.equal(ins.totals.subagentRuns, 1);
  assert.equal(ins.totals.weightedTokens, 20_000 + 100 + 500 + 100 + 500 + 100);
  assert.equal(ins.totals.activeHours, 0); // 2 minutes
  assert.equal(ins.cache.cacheWriteTokens, 21_000);
  assert.ok(ins.cache.hitRatio > 0.6 && ins.cache.hitRatio < 0.7);
  assert.deepEqual(ins.models.map((m) => [m.model, m.mainCalls, m.subagentCalls]), [["claude-sonnet", 2, 0], ["claude-opus", 0, 1]]);
  const read = ins.tools.find((t) => t.name === "Read")!;
  assert.equal(read.calls, 2);
  assert.equal(read.errorRate, 0.5);
  assert.equal(read.avgResultChars, 2000);
  assert.equal(read.p90ResultChars, 3000);
  assert.equal(ins.subagents[0].agentType, "Explore");
  assert.equal(ins.subagents[0].returnedChars, 4000);
  assert.deepEqual(ins.subagents[0].models, ["claude-opus"]);
  assert.equal(ins.prompts.count, 2);
  assert.equal(ins.prompts.correctionRate, 0.5);
  assert.equal(ins.prompts.fileRefRate, 0.5);
  const [short, , mid] = ins.prompts.buckets;
  assert.equal(short.prompts, 1);
  assert.equal(short.correctionFollowRate, 1); // next prompt was a correction
  assert.equal(mid.prompts, 1);
  assert.equal(mid.correctionFollowRate, 0); // last prompt: no next
  assert.equal(ins.hourOfWeek.length, 168);
  assert.equal(ins.hourOfWeek.reduce((s, h) => s + h.weightedTokens, 0), ins.totals.weightedTokens);
  assert.equal(ins.daily.reduce((s, d) => s + d.weightedTokens, 0), ins.totals.weightedTokens);
  assert.ok(ins.daily.length >= 30 && ins.daily.length <= 32);
  assert.equal(ins.sessions[0].sessionId, "s1");
  assert.equal(ins.sessions[0].prompts, 2);

  const all = computeInsights([s1, old, other], { project: null, days: 0, now: NOW });
  assert.equal(all.scope.sessions, 3);
});

test("cold restarts, warm gaps and model switches", () => {
  const llm = [
    call("c0", 0, { ctx: 60_000, write: 60_000 }),
    call("c1", 1, { ctx: 61_000 }),
    call("c2", 31, { ctx: 62_000, write: 55_000 }),   // 30 min gap, re-written => cold
    call("c3", 32, { ctx: 63_000 }),
    call("c4", 52, { ctx: 64_000 }),                  // 20 min gap, cache read => warm
    call("c5", 53, { ctx: 65_000, write: 60_000, model: "claude-opus" }), // switch
    call("c6", 54, { ctx: 3_000, write: 3_000, model: "claude-opus" }),
    call("c7", 200, { ctx: 5_000, write: 5_000, model: "claude-opus" }), // tiny context: ignored
  ];
  const { facts, insights } = computeFacts([session("s", { llm, turns: [turn(0, 0), turn(1, 30)] })], { project: null, days: 30, now: NOW });
  assert.deepEqual(facts.coldRestarts.map((e) => e.callId), ["c2"]);
  assert.equal(facts.coldRestarts[0].userBreak, true);
  assert.equal(facts.coldRestarts[0].excess, 0); // below the 60k session baseline
  assert.deepEqual(facts.modelSwitches.map((e) => e.callId), ["c5"]);
  assert.deepEqual(facts.midGaps, { warm: 1, cold: 1 });
  assert.equal(insights.cache.coldRestarts, 1);
  assert.equal(insights.cache.coldRestartTokens, 55_000);
});

test("cold-restart recommendation fires with enough evidence and cites numbers", () => {
  const sessions: SessionDetail[] = [];
  for (let k = 0; k < 4; k++) {
    const b = k * 600;
    sessions.push(session(`s${k}`, {
      llm: [call(`a${k}`, b, { ctx: 20_000, write: 20_000 }), call(`b${k}`, b + 1, { ctx: 90_000, write: 70_000 }), call(`c${k}`, b + 120, { ctx: 92_000, write: 90_000 })],
      turns: [turn(0, b), turn(1, b + 119)],
    }));
  }
  const ins = computeInsights(sessions, { project: null, days: 30, now: NOW });
  assert.equal(ins.cache.coldRestarts, 4);
  const r = ins.recommendations.find((x) => x.id === "cache-cold-restarts");
  assert.ok(r, "fires");
  assert.equal(r.category, "cache");
  assert.match(r.evidence, /4 times/);
  assert.match(r.evidence, /median 119 min/);
  assert.ok(r.estSavingsTokens! > 0);
  assert.equal(r.sessionIds.length, 4);
  // only 2 cold restarts: not enough evidence
  const few = computeInsights(sessions.slice(0, 2), { project: null, days: 30, now: NOW });
  assert.equal(few.recommendations.find((x) => x.id === "cache-cold-restarts"), undefined);
});

test("short prompts followed by corrections => prompting recommendation", () => {
  const turns: Turn[] = [];
  let m = 0;
  // 12 short prompts, each followed by a correction; 6 detailed prompts followed by normal prompts
  for (let i = 0; i < 12; i++) {
    turns.push(turn(turns.length, m++, { promptChars: 30 }));
    turns.push(turn(turns.length, m++, { promptChars: 120, isCorrection: true }));
  }
  for (let i = 0; i < 6; i++) {
    turns.push(turn(turns.length, m++, { promptChars: 600 }));
    turns.push(turn(turns.length, m++, { promptChars: 120 }));
  }
  const ins = computeInsights([session("s", { llm: [call("x", 0)], turns })], { project: null, days: 30, now: NOW });
  assert.equal(ins.prompts.buckets[0].correctionFollowRate, 1);
  assert.equal(ins.prompts.buckets[2].correctionFollowRate, 0);
  const r = ins.recommendations.find((x) => x.id === "prompt-short-vague");
  assert.ok(r);
  assert.match(r.evidence, /100% of your short prompts/);
  const corr = ins.recommendations.find((x) => x.id === "prompt-corrections");
  assert.ok(corr, "12/36 = 33% corrections => plan-mode recommendation");
  assert.equal(corr.impact, "high");
});

test("prompts without file refs needing more tool calls => file-ref recommendation", () => {
  const turns: Turn[] = [];
  for (let i = 0; i < 6; i++) turns.push(turn(turns.length, turns.length, { hasFileRefs: true, toolCalls: 3, weightedTokens: 5_000 }));
  for (let i = 0; i < 12; i++) turns.push(turn(turns.length, turns.length, { hasFileRefs: false, toolCalls: 10, weightedTokens: 15_000 }));
  const ins = computeInsights([session("s", { llm: [call("x", 0)], turns })], { project: null, days: 30, now: NOW });
  const r = ins.recommendations.find((x) => x.id === "prompt-file-refs");
  assert.ok(r);
  assert.match(r.evidence, /3\.0 tool calls.*10\.0 tool calls/);
});

test("subagent rules: trivial runs and search agents on Opus", () => {
  const llm: LlmCall[] = [call("m", 0)];
  const agents: Subagent[] = [];
  const tools: ToolCall[] = [];
  for (let i = 0; i < 6; i++) {
    const id = `ag${i}`;
    llm.push(call(`x${i}`, i + 1, { agentId: id, model: "claude-opus-4", ctx: 60_000, write: 60_000 }));
    agents.push(agent(id, i + 1, { agentType: "Explore", toolCalls: 1, totalTokens: 60_100 }));
    tools.push(tool(`g${i}`, i + 1, "Grep", { agentId: id }));
  }
  const ins = computeInsights([session("s", { llm, agents, tools, turns: [turn(0, 0)] })], { project: null, days: 30, now: NOW });
  const trivial = ins.recommendations.find((x) => x.id === "subagent-trivial");
  assert.ok(trivial);
  assert.match(trivial.evidence, /6 of 6 subagent runs/);
  const model = ins.recommendations.find((x) => x.id === "subagent-cheaper-model");
  assert.ok(model);
  assert.match(model.evidence, /Explore ×6/);
  assert.equal(model.category, "models");
});

test("tool rules: huge Read results and failing Bash", () => {
  const tools: ToolCall[] = [];
  for (let i = 0; i < 6; i++) tools.push(tool(`r${i}`, i, "Read", { resultChars: 60_000, inputSummary: `/src/big${i}.ts` }));
  for (let i = 0; i < 12; i++) tools.push(tool(`b${i}`, i, "Bash", { isError: i % 2 === 0, attributedTokens: 2_000 }));
  const ins = computeInsights([session("s", { llm: [call("x", 0)], tools, turns: [turn(0, 0)] })], { project: null, days: 30, now: NOW });
  const huge = ins.recommendations.find((x) => x.id === "tool-huge-results:Read");
  assert.ok(huge);
  assert.match(huge.action, /offset\/limit/);
  assert.match(huge.evidence, /6 of 6 Read calls/);
  const err = ins.recommendations.find((x) => x.id === "tool-errors:Bash");
  assert.ok(err);
  assert.match(err.evidence, /failed 6 of 12/);
  assert.match(err.action, /CLAUDE\.md/);
});

test("small clean dataset produces no recommendations; empty input is safe", () => {
  const ins = computeInsights([session("s", { llm: [call("a", 0), call("b", 1)], tools: [tool("t", 0, "Read")], turns: [turn(0, 0)] })], { project: null, days: 30, now: NOW });
  assert.deepEqual(ids(ins.recommendations), []);
  const empty = computeInsights([], { project: null, days: 7, now: NOW });
  assert.equal(empty.scope.sessions, 0);
  assert.deepEqual(empty.daily, []);
  assert.deepEqual(empty.recommendations, []);
  assert.equal(empty.cache.hitRatio, 0);
});

test("recommendations are sorted by impact then savings", () => {
  const tools: ToolCall[] = [];
  for (let i = 0; i < 6; i++) tools.push(tool(`r${i}`, i, "Read", { resultChars: 60_000 }));
  for (let i = 0; i < 12; i++) tools.push(tool(`b${i}`, i, "Bash", { isError: i % 2 === 0 }));
  const turns: Turn[] = [];
  for (let i = 0; i < 30; i++) turns.push(turn(i, i, { isCorrection: i % 3 === 1 }));
  const ins = computeInsights([session("s", { llm: [call("x", 0)], tools, turns })], { project: null, days: 30, now: NOW });
  const rank = { high: 0, medium: 1, low: 2 };
  for (let i = 1; i < ins.recommendations.length; i++) {
    const a = ins.recommendations[i - 1], b = ins.recommendations[i];
    assert.ok(rank[a.impact] < rank[b.impact] || (rank[a.impact] === rank[b.impact] && (a.estSavingsTokens ?? -1) >= (b.estSavingsTokens ?? -1)));
  }
});
