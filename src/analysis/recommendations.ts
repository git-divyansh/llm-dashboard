// Cross-session recommendations. Each rule only fires with enough evidence, cites the
// user's own numbers, and gives one concrete action. Deterministic, no LLM calls.
//
// estSavingsTokens = weighted tokens (input + cacheCreation + output) per week that the
// action could plausibly save. Rough by design; each rule documents its formula.
// null = the benefit is real but not measurable in tokens (quality, cost per token).
import type { Recommendation, Subagent, ToolCall } from "../shared/types.ts";
import type { Facts, SessionSlice } from "./insights.ts";
import { median, quantile, totalOf, weightedOf } from "./stats.ts";
import { toolSuggestion } from "./index.ts";

export const REC_THRESHOLDS = {
  // impact from estimated savings as a share of weekly weighted tokens
  impactHighShare: 0.1,
  impactMediumShare: 0.03,
  // cache
  coldMinCount: 3,
  coldMinShare: 0.03,
  lowHitRatio: 0.8,
  lowHitMinInput: 2_000_000,
  switchMinCount: 2,
  switchMinTokens: 100_000,
  // context
  longMinCalls: 20,
  longMinShare: 0.1,
  longPeakShareOfWindow: 0.5,
  longGrowthFactor: 2,
  longMinGrowth: 40_000,
  baselineWarn: 35_000,
  baselineTypical: 20_000,
  // prompting
  shortMinPrompts: 10,
  detailedMinPrompts: 5,
  shortMinFollowRate: 0.15,
  shortVsDetailedFactor: 1.5,
  refsMinWith: 5,
  refsMinWithout: 10,
  refsToolFactor: 1.3,
  refsMinToolDiff: 3,
  correctionMinPrompts: 20,
  correctionMedium: 0.12,
  correctionHigh: 0.2,
  // subagents
  agentMinRuns: 3,
  agentHeavyShare: 0.15,
  agentHeavyAvg: 150_000,
  agentVerboseAvgChars: 6_000,
  agentConciseChars: 3_000,
  trivialMaxTools: 2,
  trivialMinWeighted: 20_000,
  trivialMinCount: 4,
  trivialMinShare: 0.25,
  cheapModelMinRuns: 3,
  cheapModelMinWeighted: 200_000,
  readOnlyShare: 0.8,
  // tools
  hugeResultChars: 20_000,
  hugeOkChars: 8_000,
  hugeMinCalls: 5,
  hugeMinBigCalls: 3,
  errorMinCalls: 10,
  errorMinErrors: 5,
  errorRate: 0.15,
  mcpShare: 0.15,
  mainSearchMinCalls: 40,
  mainSearchMinChars: 300_000,
  mainSearchShare: 0.4,
  mainSearchSessionMin: 15,
};
const R = REC_THRESHOLDS;

const fmt = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));
const pct = (x: number) => `${Math.round(x * 100)}%`;
const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : /(s|sh|ch|x)$/.test(w) ? "es" : "s"}`;

type Rec = Recommendation;
type Ctx = Facts & { weeklyWeighted: number; perWeek: (tokens: number) => number };

function impactFor(ctx: Ctx, weekly: number | null, fallback: Rec["impact"]): Rec["impact"] {
  if (weekly == null || ctx.weeklyWeighted <= 0) return fallback;
  const share = weekly / ctx.weeklyWeighted;
  return share >= R.impactHighShare ? "high" : share >= R.impactMediumShare ? "medium" : "low";
}

/** Sessions ranked by a per-session score, top n ids with score > 0. */
function topSessions(scores: Map<string, number>, n = 5): string[] {
  return [...scores.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
}
function addScore(m: Map<string, number>, k: string, v: number) {
  m.set(k, (m.get(k) ?? 0) + v);
}

// ---------------------------------------------------------------- cache

/** Cold restarts. Savings: half of the re-written context above a fresh session's baseline
 *  (assumes about half of resumes were for a new task, where a fresh session is enough). */
function coldRestarts(ctx: Ctx): Rec[] {
  const ev = ctx.coldRestarts;
  const tokens = sum(ev.map((e) => e.cacheCreation));
  const share = ratio(tokens, ctx.ins.totals.weightedTokens);
  if (ev.length < R.coldMinCount || share < R.coldMinShare) return [];
  const gaps = ev.map((e) => e.gapMs / 60_000);
  const over1h = gaps.filter((g) => g > 60).length;
  const breaks = ev.filter((e) => e.userBreak).length;
  const waits = ev.length - breaks;
  const scores = new Map<string, number>();
  for (const e of ev) addScore(scores, e.sessionId, e.cacheCreation);
  const weekly = ctx.perWeek(sum(ev.map((e) => e.excess)) * 0.5);
  // If most 5–60 min gaps kept the cache warm, this user's cache lives ~1h.
  const hourTtl = ctx.midGaps.warm > ctx.midGaps.cold;
  const ttl = hourTtl ? "about an hour" : "about 5 minutes";
  return [{
    id: "cache-cold-restarts",
    category: "cache",
    impact: impactFor(ctx, weekly, "medium"),
    title: "Start a fresh session (or /compact first) instead of resuming after a break",
    evidence:
      `${ev.length} times a session continued after an idle gap (median ${Math.round(median(gaps))} min, ` +
      `${over1h} over an hour) and re-wrote ~${fmt(tokens / ev.length)} tokens of context to the cache each time: ` +
      `${fmt(tokens)} tokens, ${pct(share)} of your weighted usage. ` +
      `${breaks} followed your own break` + (waits ? `, ${waits} came while waiting on a long tool or subagent.` : ".") +
      (hourTtl ? ` Shorter gaps (5–60 min) kept the cache warm ${ctx.midGaps.warm} of ${ctx.midGaps.warm + ctx.midGaps.cold} times, so your cache lives ~1 hour.` : ""),
    action:
      `The prompt cache expires after ${ttl} idle, so the next message re-sends the whole conversation at full price. ` +
      "After a longer break, start a new session or /clear if the next task is different. If you'll continue the same task, " +
      "run /compact before you step away (cheap while the cache is still warm) so the resume re-sends a short summary." +
      (waits > breaks ? " Split very long subagent/command runs so the main thread isn't idle for more than 5 minutes." : ""),
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

function lowHitRatio(ctx: Ctx, coldFired: boolean): Rec[] {
  const c = ctx.ins.cache;
  const inputish = c.cacheReadTokens + c.cacheWriteTokens + c.uncachedInputTokens;
  if (inputish < R.lowHitMinInput || c.hitRatio >= R.lowHitRatio) return [];
  let starts = 0;
  for (const s of ctx.slices) {
    const seen = new Set<string>();
    for (const call of s.llm) {
      const k = call.agentId ?? "main";
      if (seen.has(k)) continue;
      seen.add(k);
      starts += call.usage.cacheCreation;
    }
  }
  const cold = c.coldRestartTokens;
  const sw = sum(ctx.modelSwitches.map((e) => e.cacheCreation));
  const causes: [string, number, string][] = [
    ["session and subagent starts", starts, "Fewer, longer-lived sessions and fewer tiny subagent runs: every new session/subagent writes its full system prompt and tools to cache."],
    ["resumes after idle gaps", cold, "Avoid resuming after >5 min breaks (see the cold-restart recommendation)."],
    ["model switches", sw, "Pick the model at session start instead of switching with /model mid-session."],
  ];
  causes.sort((a, b) => b[1] - a[1]);
  if (coldFired && causes[0][0] === "resumes after idle gaps") return [];
  return [{
    id: "cache-low-hit-ratio",
    category: "cache",
    impact: "medium",
    title: "Raise your prompt-cache hit ratio",
    evidence:
      `Only ${pct(c.hitRatio)} of input tokens were served from cache (well-cached Claude Code sessions are usually above 90%). ` +
      `Of ${fmt(c.cacheWriteTokens)} tokens written to cache: ${causes.map(([n, v]) => `${fmt(v)} at ${n}`).join(", ")}.`,
    action: causes[0][2],
    estSavingsTokens: null,
    sessionIds: [],
  }];
}

/** Model switches. Savings: the whole re-write above baseline (staying on one model keeps the cache). */
function modelSwitches(ctx: Ctx): Rec[] {
  const ev = ctx.modelSwitches;
  const tokens = sum(ev.map((e) => e.cacheCreation));
  if (ev.length < R.switchMinCount || tokens < R.switchMinTokens) return [];
  const pairs = new Map<string, number>();
  for (const e of ev) addScore(pairs, `${e.fromModel} → ${e.toModel}`, 1);
  const top = [...pairs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, n]) => `${k} (${n}×)`);
  const scores = new Map<string, number>();
  for (const e of ev) addScore(scores, e.sessionId, e.cacheCreation);
  const weekly = ctx.perWeek(sum(ev.map((e) => e.excess)));
  return [{
    id: "model-switch-cache",
    category: "models",
    impact: impactFor(ctx, weekly, "low"),
    title: "Pick the model at the start instead of switching mid-session",
    evidence:
      `${plural(ev.length, "model switch")} inside running sessions (${top.join(", ")}) re-wrote ${fmt(tokens)} tokens: ` +
      `each model has its own cache, so the first call after a switch re-sends the whole conversation uncached.`,
    action:
      "Choose the model when the session starts. For a one-off question that needs a different model, " +
      "use a subagent with that model or a separate session instead of /model in a long conversation.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

// ---------------------------------------------------------------- context

function longSessions(ctx: Ctx): Rec[] {
  type Hit = { s: SessionSlice; early: number; late: number; peak: number; calls: number };
  const hits: Hit[] = [];
  let compactions = 0;
  for (const s of ctx.slices) {
    const main = s.llm.filter((c) => c.agentId === null && c.contextTokens > 0);
    if (main.length < R.longMinCalls) continue;
    const peak = main.reduce((m, c) => Math.max(m, c.contextTokens), 0);
    if (peak < R.longPeakShareOfWindow * s.window) continue;
    const third = Math.floor(main.length / 3);
    const avg = (xs: number[]) => ratio(sum(xs), xs.length);
    const e = avg(main.slice(0, third).map((c) => c.contextTokens));
    const l = avg(main.slice(-third).map((c) => c.contextTokens));
    if (l < R.longGrowthFactor * e || l - e < R.longMinGrowth) continue;
    hits.push({ s, early: e, late: l, peak, calls: main.length });
    compactions += s.d.compactions.length;
  }
  const hitTotal = sum(hits.map((h) => h.s.total));
  const shareTotal = ratio(hitTotal, ctx.ins.totals.totalTokens);
  if (shareTotal < R.longMinShare || (hits.length < 2 && shareTotal < 0.2)) return [];
  const avg = (f: (h: Hit) => number) => ratio(sum(hits.map(f)), hits.length);
  const window = Math.min(...hits.map((h) => h.s.window));
  const biggest = [...hits].sort((a, b) => b.s.total - a.s.total)[0];
  return [{
    id: "context-long-sessions",
    category: "context",
    impact: shareTotal >= 0.3 ? "high" : "medium",
    title: "Split long sessions: one task per session, /clear between unrelated tasks",
    evidence:
      `${plural(hits.length, "session")} grew past ${fmt(R.longPeakShareOfWindow * window)} tokens of context and used ` +
      `${pct(shareTotal)} of all tokens${compactions ? ` (${plural(compactions, "auto-compaction")})` : ""}. ` +
      `Late in those sessions each call re-read ~${fmt(avg((h) => h.late))} tokens vs ~${fmt(avg((h) => h.early))} early on ` +
      `(${(avg((h) => h.late) / Math.max(1, avg((h) => h.early))).toFixed(1)}×). ` +
      `Largest: ${fmt(biggest.s.total)} tokens over ${biggest.calls} calls, peak ${fmt(biggest.peak)}.`,
    action:
      "Every call re-reads the whole conversation, and quality drops as it fills up. Use /clear when you switch to an " +
      "unrelated task, /compact at natural breakpoints (a feature done, tests green) before the context is half full, " +
      "and keep long-lived notes in a file (e.g. PLAN.md) instead of the chat. Long-running agent loops are the same: " +
      "hand each step a fresh session or subagent.",
    estSavingsTokens: null,
    sessionIds: hits.sort((a, b) => b.s.total - a.s.total).slice(0, 5).map((h) => h.s.d.sessionId),
  }];
}

const mcpServer = (name: string) => (name.startsWith("mcp__") ? name.split("__")[1] ?? name : null);

/** Session baseline. Savings: (baseline - typical) written once per session start. */
function sessionBaseline(ctx: Ctx): Rec[] {
  const bases: number[] = [];
  for (const s of ctx.slices) {
    if (s.baselineContext <= 0) continue;
    const firstPrompt = s.d.turns?.[0]?.promptChars ?? 0;
    bases.push(Math.max(0, s.baselineContext - firstPrompt / 4));
  }
  if (bases.length < 3) return [];
  const med = median(bases);
  if (med < R.baselineWarn) return [];
  const servers = new Map<string, number>();
  for (const s of ctx.slices) for (const t of s.tools) {
    const m = mcpServer(t.name);
    if (m) addScore(servers, m, 1);
  }
  const weekly = ctx.perWeek((med - R.baselineTypical) * bases.length);
  return [{
    id: "context-session-baseline",
    category: "context",
    impact: impactFor(ctx, weekly, "low"),
    title: "Trim what every session loads before you type (MCP servers, CLAUDE.md)",
    evidence:
      `Your sessions start at a median ~${fmt(med)} tokens before any work (system prompt, tool definitions, MCP servers, CLAUDE.md, memory); ` +
      `a plain Claude Code session starts near ${fmt(R.baselineTypical)}. ` +
      (servers.size
        ? `MCP servers actually used: ${[...servers.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n} calls)`).join(", ")}.`
        : "No MCP tools were called in this period."),
    action:
      "Disable MCP servers you don't use in this project (/mcp, or per-project .mcp.json instead of global config), and keep " +
      "CLAUDE.md to the essentials (commands, conventions) with links to longer docs Claude can read when needed.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: [],
  }];
}

// ---------------------------------------------------------------- prompting

interface PromptRow { s: SessionSlice; chars: number; next: boolean | null; weighted: number; tools: number; refs: boolean; corr: boolean }
function promptRows(ctx: Ctx): PromptRow[] {
  const rows: PromptRow[] = [];
  for (const s of ctx.slices) s.turns.forEach((t, i) => rows.push({
    s, chars: t.promptChars, next: s.nextIsCorrection[i], weighted: t.weightedTokens, tools: t.toolCalls, refs: t.hasFileRefs, corr: t.isCorrection,
  }));
  return rows;
}

/** Short prompts followed by corrections. Savings: the extra correction rounds (rate gap × short
 *  prompts) times the average cost of a correction turn. */
function shortPrompts(ctx: Ctx, rows: PromptRow[]): Rec[] {
  const short = rows.filter((r) => r.chars < 80 && r.next !== null);
  const detailed = rows.filter((r) => r.chars >= 300 && r.next !== null);
  if (short.length < R.shortMinPrompts || detailed.length < R.detailedMinPrompts) return [];
  const sr = ratio(short.filter((r) => r.next).length, short.length);
  const dr = ratio(detailed.filter((r) => r.next).length, detailed.length);
  if (sr < R.shortMinFollowRate || sr < R.shortVsDetailedFactor * dr) return [];
  const corrTurns = rows.filter((r) => r.corr);
  const avgCorr = ratio(sum(corrTurns.map((r) => r.weighted)), corrTurns.length);
  const weekly = ctx.perWeek((sr - dr) * short.length * avgCorr);
  const scores = new Map<string, number>();
  for (const r of short) if (r.next) addScore(scores, r.s.d.sessionId, 1);
  return [{
    id: "prompt-short-vague",
    category: "prompting",
    impact: impactFor(ctx, weekly, "medium"),
    title: "Front-load context: say where, what 'done' looks like, and how to check",
    evidence:
      `${pct(sr)} of your short prompts (<80 chars, ${short.length}) were followed by a correction, vs ${pct(dr)} after ` +
      `detailed prompts (300+ chars, ${detailed.length}). Median prompt: ${Math.round(median(rows.map((r) => r.chars)))} chars.`,
    action:
      "When starting a task, write 2–4 sentences: the file or area (@src/x.ts), the expected behaviour or acceptance " +
      "criteria, constraints (what not to touch), and the command that proves it works (e.g. npm test). " +
      "Short follow-ups are fine once that context is set.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

/** Prompts without file refs cost more tool calls. Savings: the token gap for a quarter of the
 *  prompts without refs (the share we assume could have named a file). */
function fileRefs(ctx: Ctx, rows: PromptRow[]): Rec[] {
  const work = rows.filter((r) => r.tools > 0 && !r.corr);
  const withR = work.filter((r) => r.refs), without = work.filter((r) => !r.refs);
  if (withR.length < R.refsMinWith || without.length < R.refsMinWithout) return [];
  const avg = (rs: PromptRow[], f: (r: PromptRow) => number) => ratio(sum(rs.map(f)), rs.length);
  const tw = avg(withR, (r) => r.tools), tn = avg(without, (r) => r.tools);
  if (tn < R.refsToolFactor * tw || tn - tw < R.refsMinToolDiff) return [];
  const ww = avg(withR, (r) => r.weighted), wn = avg(without, (r) => r.weighted);
  const weekly = ctx.perWeek(Math.max(0, wn - ww) * without.length * 0.25);
  return [{
    id: "prompt-file-refs",
    category: "prompting",
    impact: impactFor(ctx, weekly, "low"),
    title: "Name the files: @path or file:line saves Claude the search",
    evidence:
      `Prompts that named files (${pct(ctx.ins.prompts.fileRefRate)} of prompts) needed ${tw.toFixed(1)} tool calls and ` +
      `${fmt(ww)} tokens on average; prompts without file references needed ${tn.toFixed(1)} tool calls and ${fmt(wn)} tokens.`,
    action:
      "When you know where the change goes, say it: @src/api/users.ts, users.ts:120, or the function/component name. " +
      "Claude then skips the Glob/Grep/Read hunt and its results never enter the context.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: [],
  }];
}

/** High correction rate. Savings: half the tokens spent on turns that then had to be corrected. */
function corrections(ctx: Ctx, rows: PromptRow[]): Rec[] {
  const p = ctx.ins.prompts;
  if (p.count < R.correctionMinPrompts || p.correctionRate < R.correctionMedium) return [];
  const wasted = sum(rows.filter((r) => r.next === true).map((r) => r.weighted));
  const weekly = ctx.perWeek(wasted * 0.5);
  const scores = new Map<string, number>();
  for (const r of rows) if (r.corr) addScore(scores, r.s.d.sessionId, 1);
  const n = rows.filter((r) => r.corr).length;
  return [{
    id: "prompt-corrections",
    category: "prompting",
    impact: p.correctionRate >= R.correctionHigh ? "high" : impactFor(ctx, weekly, "medium"),
    title: "Agree on a plan before edits (plan mode) to cut back-and-forth",
    evidence:
      `${pct(p.correctionRate)} of your prompts (${n} of ${p.count}) were corrections ("no", "that's not it", "still doesn't work"…). ` +
      `The turns that had to be corrected used ${fmt(wasted)} weighted tokens.`,
    action:
      "For multi-step or ambiguous changes, start in plan mode (Shift+Tab) and approve the plan before any edit. " +
      "State acceptance criteria up front, and ask Claude to run the test or command that proves the fix before it reports done.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

// ---------------------------------------------------------------- subagents

interface Run { s: SessionSlice; a: Subagent; weighted: number; total: number; returned: number; readOnly: number; tools: ToolCall[]; models: Set<string> }
const READ_ONLY = new Set(["Read", "Grep", "Glob", "LS", "WebSearch", "WebFetch", "ToolSearch"]);
const SEARCHY_TYPE = /explore|search|research|find|scan|lookup|locat|investigat|docs|guide|review/i;

function runsOf(ctx: Ctx): Run[] {
  const runs: Run[] = [];
  for (const s of ctx.slices) {
    const parent = new Map<string, number>();
    for (const t of s.d.tools) if (t.subagentId) parent.set(t.subagentId, t.resultChars);
    for (const a of s.agents) {
      const calls = s.d.llm.filter((c) => c.agentId === a.agentId);
      const tools = s.d.tools.filter((t) => t.agentId === a.agentId);
      runs.push({
        s, a,
        weighted: sum(calls.map((c) => weightedOf(c.usage))),
        total: sum(calls.map((c) => totalOf(c.usage))),
        returned: parent.get(a.agentId) ?? 0,
        readOnly: ratio(tools.filter((t) => READ_ONLY.has(t.name)).length, tools.length),
        tools,
        models: new Set(calls.map((c) => c.model).filter((m) => m && m !== "<synthetic>")),
      });
    }
  }
  return runs;
}

function byType(runs: Run[]): Map<string, Run[]> {
  const m = new Map<string, Run[]>();
  for (const r of runs) {
    let arr = m.get(r.a.agentType);
    if (!arr) m.set(r.a.agentType, (arr = []));
    arr.push(r);
  }
  return m;
}

/** Heavy subagent types. Savings: a quarter of their weighted tokens (narrower brief). */
function heavyAgents(ctx: Ctx, runs: Run[]): Rec[] {
  const out: Rec[] = [];
  for (const [type, rs] of byType(runs)) {
    if (rs.length < R.agentMinRuns) continue;
    const t = sum(rs.map((r) => r.total));
    const w = sum(rs.map((r) => r.weighted));
    const share = ratio(w, ctx.ins.totals.weightedTokens), avg = t / rs.length;
    if (share < R.agentHeavyShare || avg < R.agentHeavyAvg) continue;
    const avgTools = ratio(sum(rs.map((r) => r.a.toolCalls)), rs.length);
    const weekly = ctx.perWeek(sum(rs.map((r) => r.weighted)) * 0.25);
    out.push({
      id: `subagent-heavy:${type}`,
      category: "subagents",
      impact: impactFor(ctx, weekly, "medium"),
      title: `Give '${type}' subagents a narrower brief and a stop condition`,
      evidence:
        `'${type}' ran ${rs.length}× averaging ${fmt(avg)} tokens and ${avgTools.toFixed(0)} tool calls per run ` +
        `(${fmt(w)} weighted, ${pct(share)} of your weighted usage in this period).`,
      action:
        `When delegating to '${type}', name the folders/files to look in, the exact question to answer, and when to stop ` +
        `("stop once you find the handler"). Ask for a short report instead of open-ended exploration.`,
      estSavingsTokens: Math.round(weekly),
      sessionIds: [...new Set(rs.sort((a, b) => b.total - a.total).map((r) => r.s.d.sessionId))].slice(0, 5),
    });
  }
  return out;
}

/** Verbose reports. Savings: chars above a concise report (~3k chars), /4 per token, written once into main context. */
function verboseAgents(ctx: Ctx, runs: Run[]): Rec[] {
  const hits: { type: string; rs: Run[]; avg: number }[] = [];
  for (const [type, rs] of byType(runs)) {
    const withRet = rs.filter((r) => r.returned > 0);
    if (withRet.length < R.agentMinRuns) continue;
    const avg = ratio(sum(withRet.map((r) => r.returned)), withRet.length);
    if (avg >= R.agentVerboseAvgChars) hits.push({ type, rs: withRet, avg });
  }
  if (hits.length === 0) return [];
  hits.sort((a, b) => b.avg * b.rs.length - a.avg * a.rs.length);
  const excess = sum(hits.flatMap((h) => h.rs.map((r) => Math.max(0, r.returned - R.agentConciseChars) / 4)));
  const weekly = ctx.perWeek(excess);
  return [{
    id: "subagent-verbose-reports",
    category: "subagents",
    impact: impactFor(ctx, weekly, "low"),
    title: "Ask subagents for short reports: their reply lands in your main context",
    evidence:
      hits.slice(0, 3).map((h) => `'${h.type}' returned ~${fmt(h.avg)} chars (~${fmt(h.avg / 4)} tokens) per run over ${h.rs.length} runs`).join("; ") +
      ". That text is re-read by every later main-thread call.",
    action:
      "End delegation prompts with an output contract, e.g. \"Reply in at most 10 bullets: finding, file:line, confidence. " +
      "No code dumps.\" For custom agents, put it in the agent's .claude/agents/<name>.md.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: [...new Set(hits[0].rs.sort((a, b) => b.returned - a.returned).map((r) => r.s.d.sessionId))].slice(0, 5),
  }];
}

/** Search/read-only subagents on the top-tier model. Savings: null (same tokens, cheaper tokens). */
function agentModel(ctx: Ctx, runs: Run[]): Rec[] {
  const hits = runs.filter((r) => {
    const opus = [...r.models].some((m) => /opus/i.test(m));
    if (!opus) return false;
    return SEARCHY_TYPE.test(r.a.agentType) || (r.tools.length >= 3 && r.readOnly >= R.readOnlyShare);
  });
  const w = sum(hits.map((r) => r.weighted));
  if (hits.length < R.cheapModelMinRuns || w < R.cheapModelMinWeighted) return [];
  const types = byType(hits);
  const models = [...new Set(hits.flatMap((r) => [...r.models]))].join(", ");
  return [{
    id: "subagent-cheaper-model",
    category: "models",
    impact: ratio(w, ctx.ins.totals.weightedTokens) >= 0.1 ? "high" : "medium",
    title: "Run search/read-only subagents on Haiku or Sonnet",
    evidence:
      `${hits.length} subagent runs that only searched or read (${[...types.entries()].map(([t, rs]) => `${t} ×${rs.length}`).join(", ")}) ` +
      `ran on ${models}, using ${fmt(w)} weighted tokens (${pct(ratio(w, ctx.ins.totals.weightedTokens))} of your usage).`,
    action:
      "Set `model: haiku` (or `sonnet`) in the agent's .claude/agents/<name>.md frontmatter, or ask for it when delegating " +
      "(\"use a Haiku Explore agent\"). Finding and summarizing code rarely needs the top model; keep it for planning and tricky edits.",
    estSavingsTokens: null,
    sessionIds: [...new Set(hits.sort((a, b) => b.weighted - a.weighted).map((r) => r.s.d.sessionId))].slice(0, 5),
  }];
}

/** Trivial subagents. Savings: 70% of their weighted tokens above ~5k (a direct Grep/Read costs little). */
function trivialAgents(ctx: Ctx, runs: Run[]): Rec[] {
  const hits = runs.filter((r) => r.a.toolCalls <= R.trivialMaxTools && r.weighted >= R.trivialMinWeighted);
  if (hits.length < R.trivialMinCount || ratio(hits.length, runs.length) < R.trivialMinShare) return [];
  const weekly = ctx.perWeek(sum(hits.map((r) => Math.max(0, r.weighted - 5_000))) * 0.7);
  const avgW = ratio(sum(hits.map((r) => r.weighted)), hits.length);
  const types = [...byType(hits).entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3).map(([t, rs]) => `${t} ×${rs.length}`);
  return [{
    id: "subagent-trivial",
    category: "subagents",
    impact: impactFor(ctx, weekly, "low"),
    title: "Don't spawn a subagent for a one-step lookup",
    evidence:
      `${hits.length} of ${runs.length} subagent runs (${types.join(", ")}) made ≤${R.trivialMaxTools} tool calls yet cost ` +
      `~${fmt(avgW)} weighted tokens each: every subagent starts by loading its own system prompt and tools.`,
    action:
      "For a single lookup (\"where is X defined?\", \"read this file\"), let the main agent Grep/Read directly. Use subagents " +
      "for broad exploration, parallel independent work, or anything that would flood the main context.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: [...new Set(hits.map((r) => r.s.d.sessionId))].slice(0, 5),
  }];
}

// ---------------------------------------------------------------- tools

const NOT_RESULT_TOOLS = new Set(["Agent", "Task"]);

/** Huge tool results. Savings: result chars above ~8k per call, /4 per token (each is written to cache once). */
function hugeResults(ctx: Ctx): Rec[] {
  const all = ctx.slices.flatMap((s) => s.tools.map((t) => ({ s, t })));
  const byName = new Map<string, { s: SessionSlice; t: ToolCall }[]>();
  for (const x of all) {
    if (NOT_RESULT_TOOLS.has(x.t.name) || x.t.name.startsWith("mcp__")) continue;
    let arr = byName.get(x.t.name);
    if (!arr) byName.set(x.t.name, (arr = []));
    arr.push(x);
  }
  const cands: Rec[] = [];
  for (const [name, xs] of byName) {
    if (xs.length < R.hugeMinCalls) continue;
    const big = xs.filter((x) => x.t.resultChars > R.hugeResultChars);
    if (big.length < R.hugeMinBigCalls) continue;
    const excess = sum(xs.map((x) => Math.max(0, x.t.resultChars - R.hugeOkChars) / 4));
    const weekly = ctx.perWeek(excess);
    if (weekly <= 0) continue;
    big.sort((a, b) => b.t.resultChars - a.t.resultChars);
    const ex = big.slice(0, 2).map((x) => `"${x.t.inputSummary.slice(0, 70)}" (${fmt(x.t.resultChars)} chars)`).join(", ");
    const scores = new Map<string, number>();
    for (const x of big) addScore(scores, x.s.d.sessionId, x.t.resultChars);
    cands.push({
      id: `tool-huge-results:${name}`,
      category: "tools",
      impact: impactFor(ctx, weekly, "low"),
      title: `Keep ${name} results small`,
      evidence:
        `${big.length} of ${xs.length} ${name} calls returned more than ${fmt(R.hugeResultChars)} chars ` +
        `(p90 ${fmt(quantile(xs.map((x) => x.t.resultChars), 0.9))}). Largest: ${ex}. Every result stays in context for the rest of the session.`,
      action: toolSuggestion(name),
      estSavingsTokens: Math.round(weekly),
      sessionIds: topSessions(scores),
    });
  }
  return cands.sort((a, b) => (b.estSavingsTokens ?? 0) - (a.estSavingsTokens ?? 0)).slice(0, 3);
}

function errorAdvice(name: string): string {
  if (name === "Bash" || name === "PowerShell")
    return "Put the exact build/test/lint commands and shell quirks (Windows paths, PowerShell vs bash syntax) in CLAUDE.md, " +
      "and allow routine commands in /permissions so denials don't turn into retries.";
  if (name === "Edit" || name === "MultiEdit" || name === "Write")
    return "Edit failures usually mean the target text didn't match or the file changed underneath. Ask for smaller, " +
      "unique edits, and avoid editing the same files in your editor while Claude works.";
  if (name === "Read") return "Read errors are usually wrong paths or oversized files: give exact paths and use offset/limit for big files.";
  if (name === "WebFetch") return "Many fetches failed (blocked, 404, auth). Give working URLs, or use WebSearch first to find reachable pages.";
  if (name.startsWith("mcp__")) return "Check the MCP server's auth and config with /mcp; a failing server wastes a call (and its schema tokens) every time.";
  return "Look at the failing calls in the session view and add the fix (correct paths, flags, permissions) to CLAUDE.md.";
}

/** Tool errors. Savings: the tokens attributed to the failed calls. */
function toolErrors(ctx: Ctx): Rec[] {
  const out: Rec[] = [];
  const loopsByTool = new Map<string, number>();
  for (const s of ctx.slices) for (const f of s.d.findings) {
    if (f.kind !== "retry-loop") continue;
    const m = /^(?:\d+ consecutive )?(\S+?) (?:called|errors)/.exec(f.title);
    if (m) addScore(loopsByTool, m[1], 1);
  }
  for (const t of ctx.ins.tools) {
    const errors = Math.round(t.errorRate * t.calls);
    if (t.calls < R.errorMinCalls || errors < R.errorMinErrors || t.errorRate < R.errorRate) continue;
    const failed = ctx.slices.flatMap((s) => s.tools.filter((x) => x.name === t.name && x.isError).map((x) => ({ s, x })));
    const weekly = ctx.perWeek(sum(failed.map((f) => f.x.attributedTokens)));
    const scores = new Map<string, number>();
    for (const f of failed) addScore(scores, f.s.d.sessionId, 1);
    const loops = loopsByTool.get(t.name) ?? 0;
    out.push({
      id: `tool-errors:${t.name}`,
      category: "tools",
      impact: impactFor(ctx, weekly, "low"),
      title: `Fix why ${t.name} keeps failing`,
      evidence:
        `${t.name} failed ${errors} of ${t.calls} times (${pct(t.errorRate)})` +
        (loops ? `, with ${plural(loops, "retry loop")} flagged in session findings.` : ".") +
        " Each failure costs a round trip and usually a retry.",
      action: errorAdvice(t.name),
      estSavingsTokens: Math.round(weekly),
      sessionIds: topSessions(scores),
    });
  }
  return out.sort((a, b) => (b.estSavingsTokens ?? 0) - (a.estSavingsTokens ?? 0)).slice(0, 3);
}

/** MCP output. Savings: 30% of the tokens attributed to MCP calls. */
function mcpTools(ctx: Ctx): Rec[] {
  const mcp = ctx.ins.tools.filter((t) => t.name.startsWith("mcp__"));
  if (mcp.length === 0) return [];
  const share = sum(mcp.map((t) => t.share));
  const big = mcp.filter((t) => t.calls >= 3 && t.p90ResultChars >= R.hugeResultChars);
  if (share < R.mcpShare && big.length === 0) return [];
  const calls = ctx.slices.flatMap((s) => s.tools.filter((t) => t.name.startsWith("mcp__")).map((t) => ({ s, t })));
  // MCP results are often images (screenshots) with no char size, so use attributed tokens:
  // assume filters / text-instead-of-screenshots trim 30%.
  const weekly = ctx.perWeek(sum(calls.map((x) => x.t.attributedTokens)) * 0.3);
  const servers = new Set(mcp.map((t) => mcpServer(t.name)));
  const top = [...mcp].sort((a, b) => b.attributedTokens - a.attributedTokens).slice(0, 3);
  const scores = new Map<string, number>();
  for (const x of calls) addScore(scores, x.s.d.sessionId, x.t.resultChars);
  return [{
    id: "tool-mcp-output",
    category: "tools",
    impact: impactFor(ctx, weekly, share >= 0.3 ? "medium" : "low"),
    title: "Rein in MCP tool output",
    evidence:
      `${mcp.length} MCP tools from ${plural(servers.size, "server")} drove ${pct(share)} of tool-attributed tokens. ` +
      `Top: ${top.map((t) => `${t.name.replace(/^mcp__/, "")} (${t.calls} calls, ~${fmt(t.attributedTokens)} tokens)`).join("; ")}.` +
      (top.some((t) => /screenshot|computer/i.test(t.name)) ? " Screenshots are image tokens: each one stays in context like a large file read." : ""),
    action:
      "Ask MCP tools for less: filters, pagination, field selection, page text instead of full DOM/screenshots. " +
      "Disable servers you don't need in this project so their tool definitions aren't loaded every session.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

const SEARCH_TOOLS = new Set(["Grep", "Glob", "Read", "LS"]);
const SEARCH_CMD = /^(grep|rg|find|ls|cat|head|tail|tree|dir|get-childitem|select-string|get-content|gci|sls)\b/i;
const isSearch = (t: ToolCall) =>
  SEARCH_TOOLS.has(t.name) || ((t.name === "Bash" || t.name === "PowerShell") && SEARCH_CMD.test(t.inputSummary.trim()));

/** Main-thread exploration. Savings: half the search result tokens (a subagent's summary replaces them). */
function mainSearch(ctx: Ctx): Rec[] {
  let calls = 0, chars = 0, mainTools = 0;
  const scores = new Map<string, number>();
  let sessions = 0;
  for (const s of ctx.slices) {
    const main = s.tools.filter((t) => t.agentId === null);
    const srch = main.filter(isSearch);
    mainTools += main.length;
    calls += srch.length;
    const c = sum(srch.map((t) => t.resultChars));
    chars += c;
    if (srch.length >= R.mainSearchSessionMin) { sessions++; scores.set(s.d.sessionId, c); }
  }
  if (calls < R.mainSearchMinCalls || chars < R.mainSearchMinChars || ratio(calls, mainTools) < R.mainSearchShare || sessions === 0) return [];
  const weekly = ctx.perWeek((chars / 4) * 0.5);
  return [{
    id: "subagent-delegate-exploration",
    category: "subagents",
    impact: impactFor(ctx, weekly, "medium"),
    title: "Delegate codebase exploration to a subagent to keep the main context small",
    evidence:
      `${pct(ratio(calls, mainTools))} of main-thread tool calls were searches/reads (${calls} Grep/Glob/Read/ls-style calls in ` +
      `${plural(sessions, "heavy session")}), returning ${fmt(chars)} chars (~${fmt(chars / 4)} tokens) that stayed in the main context.`,
    action:
      "For open questions (\"how does auth work here?\", \"find everything that touches X\"), ask for an Explore subagent " +
      "and a file:line summary. Only the summary enters your main conversation, so later turns stay cheap and focused.",
    estSavingsTokens: Math.round(weekly),
    sessionIds: topSessions(scores),
  }];
}

// ---------------------------------------------------------------- entry

const IMPACT_RANK = { high: 0, medium: 1, low: 2 } as const;

export function recommend(facts: Facts): Recommendation[] {
  const weeks = Math.max(facts.weeks, 1);
  const ctx: Ctx = {
    ...facts,
    weeklyWeighted: facts.ins.totals.weightedTokens / weeks,
    perWeek: (tokens: number) => tokens / weeks,
  };
  if (facts.slices.length === 0) return [];
  const rows = promptRows(ctx);
  const runs = runsOf(ctx);
  const cold = coldRestarts(ctx);
  const recs: Rec[] = [
    ...cold,
    ...lowHitRatio(ctx, cold.length > 0),
    ...modelSwitches(ctx),
    ...longSessions(ctx),
    ...sessionBaseline(ctx),
    ...shortPrompts(ctx, rows),
    ...fileRefs(ctx, rows),
    ...corrections(ctx, rows),
    ...heavyAgents(ctx, runs),
    ...verboseAgents(ctx, runs),
    ...agentModel(ctx, runs),
    ...trivialAgents(ctx, runs),
    ...hugeResults(ctx),
    ...toolErrors(ctx),
    ...mcpTools(ctx),
    ...mainSearch(ctx),
  ];
  return recs.sort(
    (a, b) => IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact] || (b.estSavingsTokens ?? -1) - (a.estSavingsTokens ?? -1),
  );
}
