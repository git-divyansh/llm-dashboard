// Cross-session analytics for GET /api/insights. Deterministic, local, no LLM calls.
// Everything is windowed by event timestamp: an LLM call / tool call / prompt / subagent
// counts if it happened inside the last `days` days (days <= 0 = all time).
import type { Insights, LlmCall, SessionDetail, Subagent, ToolCall, TokenUsage, Turn } from "../shared/types.ts";
import { callsByAgent } from "../parser/attribution.ts";
import { contextWindowOf } from "./index.ts";
import { recommend } from "./recommendations.ts";
import { median, quantile, totalOf, weightedOf } from "./stats.ts";

export const INSIGHT_THRESHOLDS = {
  /** Prompt-cache TTL is 5 min (1h for some setups); a call after a longer gap that
   *  re-writes more than half its context to cache is a "cold restart". */
  coldGapMs: 5 * 60_000,
  longGapMs: 60 * 60_000,
  coldWriteShare: 0.5,
  /** Ignore tiny contexts: re-writing 3k tokens is noise. */
  coldMinContext: 10_000,
  /** Gaps between calls up to this long count as active time. */
  activeGapMs: 10 * 60_000,
};

export const PROMPT_BUCKETS: { label: string; minChars: number; maxChars: number | null }[] = [
  { label: "< 80 chars", minChars: 0, maxChars: 80 },
  { label: "80–300", minChars: 80, maxChars: 300 },
  { label: "300–1000", minChars: 300, maxChars: 1000 },
  { label: "1000+", minChars: 1000, maxChars: null },
];

/** One session restricted to the time window. */
export interface SessionSlice {
  d: SessionDetail;
  llm: LlmCall[];
  tools: ToolCall[];
  turns: Turn[];
  agents: Subagent[];
  /** Turn index -> whether the next prompt in the session is a correction (null = last prompt). */
  nextIsCorrection: (boolean | null)[];
  window: number;
  /** Context of the first main-thread call: system prompt + tools + CLAUDE.md + first prompt. */
  baselineContext: number;
  weighted: number;
  total: number;
}

export interface CacheEvent {
  sessionId: string;
  callId: string;
  agentId: string | null;
  gapMs: number;
  cacheCreation: number;
  contextTokens: number;
  /** cacheCreation above what a fresh session would have written anyway. */
  excess: number;
  /** A user prompt arrived during the gap (user break) vs. waiting on a tool/subagent. */
  userBreak: boolean;
  fromModel?: string;
  toModel?: string;
}

/** Everything the recommendation rules may look at. */
export interface Facts {
  ins: Omit<Insights, "recommendations">;
  slices: SessionSlice[];
  coldRestarts: CacheEvent[];
  modelSwitches: CacheEvent[];
  /** Idle gaps of 5–60 min (main + subagents, context >= coldMinContext): did the cache survive?
   *  Mostly warm => the user's cache TTL is ~1h, not 5 min. */
  midGaps: { warm: number; cold: number };
  /** Length of the observed window in weeks (>= 1/7), used to turn totals into per-week numbers. */
  weeks: number;
}

export interface InsightOptions {
  project: string | null;
  days: number;
  now?: Date;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isRealModel = (m: string) => !!m && m !== "<synthetic>" && m !== "unknown";

const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);
const round = (x: number, dp = 4) => Math.round(x * 10 ** dp) / 10 ** dp;

function sliceSession(d: SessionDetail, from: string | null, to: string): SessionSlice {
  const inWin = (ts: string | null | undefined) => !!ts && (from === null || ts >= from) && ts <= to;
  const llm = d.llm.filter((c) => inWin(c.timestamp));
  const tools = d.tools.filter((t) => inWin(t.timestamp));
  const turnsAll = d.turns ?? [];
  const nextAll = turnsAll.map((_, i) => (i + 1 < turnsAll.length ? turnsAll[i + 1].isCorrection : null));
  const turns: Turn[] = [];
  const nextIsCorrection: (boolean | null)[] = [];
  turnsAll.forEach((t, i) => {
    if (inWin(t.timestamp)) { turns.push(t); nextIsCorrection.push(nextAll[i]); }
  });
  const agents = d.agents.filter((a) => inWin(a.startedAt));
  const firstMain = d.llm.find((c) => c.agentId === null && c.contextTokens > 0);
  let weighted = 0, total = 0;
  for (const c of llm) { weighted += weightedOf(c.usage); total += totalOf(c.usage); }
  return {
    d, llm, tools, turns, agents, nextIsCorrection,
    window: contextWindowOf(d),
    baselineContext: firstMain?.contextTokens ?? 0,
    weighted, total,
  };
}

/** Cold restarts (idle gap > TTL, most context re-written) and model switches (cache invalidated). */
function cacheEvents(s: SessionSlice, from: string | null, to: string): { cold: CacheEvent[]; switches: CacheEvent[]; warmMid: number; coldMid: number } {
  const T = INSIGHT_THRESHOLDS;
  const cold: CacheEvent[] = [];
  const switches: CacheEvent[] = [];
  let warmMid = 0, coldMid = 0;
  const promptTs = (s.d.turns ?? []).map((t) => t.timestamp);
  const promptBetween = (a: string, b: string) => promptTs.some((p) => p > a && p <= b);
  for (const calls of callsByAgent(s.d.llm).values()) {
    const real = calls.filter((c) => isRealModel(c.model) && c.timestamp);
    for (let i = 1; i < real.length; i++) {
      const prev = real[i - 1], c = real[i];
      if ((from !== null && c.timestamp < from) || c.timestamp > to) continue;
      if (c.contextTokens < T.coldMinContext) continue;
      const gapMs = Date.parse(c.timestamp) - Date.parse(prev.timestamp);
      const rewrote = c.usage.cacheCreation > T.coldWriteShare * c.contextTokens;
      if (gapMs > T.coldGapMs && gapMs <= T.longGapMs && prev.model === c.model) rewrote ? coldMid++ : warmMid++;
      if (!rewrote) continue;
      const ev: CacheEvent = {
        sessionId: s.d.sessionId, callId: c.id, agentId: c.agentId, gapMs,
        cacheCreation: c.usage.cacheCreation, contextTokens: c.contextTokens,
        excess: Math.max(0, c.usage.cacheCreation - s.baselineContext),
        userBreak: promptBetween(prev.timestamp, c.timestamp),
      };
      if (gapMs > T.coldGapMs) cold.push(ev);
      else if (prev.model !== c.model) switches.push({ ...ev, fromModel: prev.model, toModel: c.model });
    }
  }
  return { cold, switches, warmMid, coldMid };
}

export function computeInsights(details: SessionDetail[], opts: InsightOptions): Insights {
  return computeFacts(details, opts).insights;
}

/** Same as computeInsights, but also returns the intermediate facts (used by tests / tuning scripts). */
export function computeFacts(details: SessionDetail[], opts: InsightOptions): { insights: Insights; facts: Facts } {
  const now = opts.now ?? new Date();
  const days = Number.isFinite(opts.days) ? opts.days : 30;
  const to = now.toISOString();
  const from = days > 0 ? new Date(now.getTime() - days * 86_400_000).toISOString() : null;
  const project = opts.project ? opts.project.toLowerCase() : null;

  const slices = details
    .filter((d) => !project || d.projectDir.toLowerCase() === project)
    .map((d) => sliceSession(d, from, to))
    .filter((s) => s.llm.length > 0 || s.turns.length > 0);

  const allLlm = slices.flatMap((s) => s.llm);
  const allTools = slices.flatMap((s) => s.tools);
  const allTurns = slices.flatMap((s) => s.turns);
  const allAgents = slices.flatMap((s) => s.agents);
  const nextCorr = slices.flatMap((s) => s.nextIsCorrection);

  // ---- scope / totals ----
  const stamps = allLlm.map((c) => c.timestamp).filter(Boolean).sort();
  const firstTs = stamps[0] ?? allTurns.map((t) => t.timestamp).sort()[0] ?? null;
  const lastTs = stamps[stamps.length - 1] ?? null;
  let activeMs = 0;
  for (let i = 1; i < stamps.length; i++) {
    const g = Date.parse(stamps[i]) - Date.parse(stamps[i - 1]);
    if (g > 0 && g <= INSIGHT_THRESHOLDS.activeGapMs) activeMs += g;
  }
  const usage: TokenUsage = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 };
  for (const c of allLlm) {
    usage.input += c.usage.input; usage.cacheCreation += c.usage.cacheCreation;
    usage.cacheRead += c.usage.cacheRead; usage.output += c.usage.output;
  }
  const weighted = weightedOf(usage);

  // ---- cache ----
  const cold: CacheEvent[] = [];
  const switches: CacheEvent[] = [];
  const midGaps = { warm: 0, cold: 0 };
  for (const s of slices) {
    const e = cacheEvents(s, from, to);
    cold.push(...e.cold);
    switches.push(...e.switches);
    midGaps.warm += e.warmMid;
    midGaps.cold += e.coldMid;
  }

  // ---- daily + hour of week (local time) ----
  type Day = { weighted: number; total: number; sessions: Set<string>; prompts: number; read: number; inputish: number };
  const dayMap = new Map<string, Day>();
  const dayOf = (key: string) => {
    let d = dayMap.get(key);
    if (!d) dayMap.set(key, (d = { weighted: 0, total: 0, sessions: new Set(), prompts: 0, read: 0, inputish: 0 }));
    return d;
  };
  const how = new Array(168).fill(0);
  for (const s of slices) {
    for (const c of s.llm) {
      const dt = new Date(c.timestamp);
      if (Number.isNaN(dt.getTime())) continue;
      const day = dayOf(localDate(dt));
      day.weighted += weightedOf(c.usage);
      day.total += totalOf(c.usage);
      day.sessions.add(s.d.sessionId);
      day.read += c.usage.cacheRead;
      day.inputish += c.usage.cacheRead + c.usage.cacheCreation + c.usage.input;
      how[dt.getDay() * 24 + dt.getHours()] += weightedOf(c.usage);
    }
    for (const t of s.turns) {
      const dt = new Date(t.timestamp);
      if (!Number.isNaN(dt.getTime())) dayOf(localDate(dt)).prompts++;
    }
  }
  const daily: Insights["daily"] = [];
  if (dayMap.size > 0) {
    const keys = [...dayMap.keys()].sort();
    const start = from ? new Date(from) : new Date(keys[0] + "T00:00:00");
    const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const endKey = localDate(now) > keys[keys.length - 1] ? localDate(now) : keys[keys.length - 1];
    for (let guard = 0; guard < 4000; guard++) {
      const key = localDate(cur);
      const d = dayMap.get(key);
      daily.push({
        date: key,
        weightedTokens: d?.weighted ?? 0,
        totalTokens: d?.total ?? 0,
        sessions: d?.sessions.size ?? 0,
        prompts: d?.prompts ?? 0,
        cacheHitRatio: d ? round(ratio(d.read, d.inputish)) : 0,
      });
      if (key >= endKey) break;
      cur.setDate(cur.getDate() + 1);
    }
  }
  const hourOfWeek = how.map((w, i) => ({ dow: Math.floor(i / 24), hour: i % 24, weightedTokens: w }));

  // ---- models ----
  const modelMap = new Map<string, Insights["models"][number]>();
  for (const c of allLlm) {
    if (!isRealModel(c.model)) continue;
    let m = modelMap.get(c.model);
    if (!m) modelMap.set(c.model, (m = { model: c.model, calls: 0, weightedTokens: 0, share: 0, mainCalls: 0, subagentCalls: 0 }));
    m.calls++;
    m.weightedTokens += weightedOf(c.usage);
    if (c.agentId === null) m.mainCalls++; else m.subagentCalls++;
  }
  const models = [...modelMap.values()]
    .map((m) => ({ ...m, share: round(ratio(m.weightedTokens, weighted)) }))
    .sort((a, b) => b.weightedTokens - a.weightedTokens);

  // ---- tools ----
  const toolMap = new Map<string, { calls: number; errors: number; attributed: number; chars: number[] }>();
  for (const t of allTools) {
    let e = toolMap.get(t.name);
    if (!e) toolMap.set(t.name, (e = { calls: 0, errors: 0, attributed: 0, chars: [] }));
    e.calls++;
    if (t.isError) e.errors++;
    e.attributed += t.attributedTokens;
    e.chars.push(t.resultChars);
  }
  const attributedSum = [...toolMap.values()].reduce((s, e) => s + e.attributed, 0);
  const tools = [...toolMap.entries()]
    .map(([name, e]) => ({
      name,
      calls: e.calls,
      errorRate: round(ratio(e.errors, e.calls)),
      attributedTokens: e.attributed,
      share: round(ratio(e.attributed, attributedSum)),
      avgResultChars: Math.round(ratio(e.chars.reduce((s, x) => s + x, 0), e.calls)),
      p90ResultChars: quantile(e.chars, 0.9),
    }))
    .sort((a, b) => b.attributedTokens - a.attributedTokens || b.calls - a.calls);

  // ---- subagents ----
  const parentChars = new Map<string, number>();
  for (const s of slices) for (const t of s.d.tools) if (t.subagentId) parentChars.set(s.d.sessionId + "/" + t.subagentId, t.resultChars);
  const typeMap = new Map<string, { runs: number; total: number; toolCalls: number; durations: number[]; returned: number; models: Set<string> }>();
  for (const s of slices) {
    for (const a of s.agents) {
      let e = typeMap.get(a.agentType);
      if (!e) typeMap.set(a.agentType, (e = { runs: 0, total: 0, toolCalls: 0, durations: [], returned: 0, models: new Set() }));
      e.runs++;
      e.total += a.totalTokens;
      e.toolCalls += a.toolCalls;
      const dur = a.startedAt && a.endedAt ? Date.parse(a.endedAt) - Date.parse(a.startedAt) : NaN;
      if (Number.isFinite(dur) && dur >= 0) e.durations.push(dur);
      e.returned += parentChars.get(s.d.sessionId + "/" + a.agentId) ?? 0;
      const used = new Set(s.d.llm.filter((c) => c.agentId === a.agentId && isRealModel(c.model)).map((c) => c.model));
      if (used.size === 0 && a.model && isRealModel(a.model) && a.model !== "inherit") used.add(a.model);
      for (const m of used) e.models.add(m);
    }
  }
  const subagents = [...typeMap.entries()]
    .map(([agentType, e]) => ({
      agentType,
      runs: e.runs,
      totalTokens: e.total,
      avgTokens: Math.round(ratio(e.total, e.runs)),
      avgToolCalls: round(ratio(e.toolCalls, e.runs), 1),
      avgDurationMs: Math.round(ratio(e.durations.reduce((s, x) => s + x, 0), e.durations.length)),
      returnedChars: e.returned,
      models: [...e.models].sort(),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // ---- prompts ----
  const buckets = PROMPT_BUCKETS.map((b) => {
    const idx = allTurns.map((t, i) => i).filter((i) => {
      const n = allTurns[i].promptChars;
      return n >= b.minChars && (b.maxChars === null || n < b.maxChars);
    });
    const withNext = idx.filter((i) => nextCorr[i] !== null);
    return {
      ...b,
      prompts: idx.length,
      avgWeightedTokens: Math.round(ratio(idx.reduce((s, i) => s + allTurns[i].weightedTokens, 0), idx.length)),
      avgToolCalls: round(ratio(idx.reduce((s, i) => s + allTurns[i].toolCalls, 0), idx.length), 1),
      correctionFollowRate: round(ratio(withNext.filter((i) => nextCorr[i] === true).length, withNext.length)),
    };
  });
  const prompts: Insights["prompts"] = {
    count: allTurns.length,
    medianChars: median(allTurns.map((t) => t.promptChars)),
    correctionRate: round(ratio(allTurns.filter((t) => t.isCorrection).length, allTurns.length)),
    fileRefRate: round(ratio(allTurns.filter((t) => t.hasFileRefs).length, allTurns.length)),
    buckets,
  };

  // ---- sessions ----
  const sessions = slices
    .map((s) => {
      const st = s.llm[0]?.timestamp ?? s.turns[0]?.timestamp ?? s.d.startedAt;
      const en = s.llm[s.llm.length - 1]?.timestamp ?? s.d.endedAt;
      const dur = st && en ? Date.parse(en) - Date.parse(st) : 0;
      const peak = s.llm.filter((c) => c.agentId === null).reduce((m, c) => Math.max(m, c.contextTokens), 0);
      return {
        sessionId: s.d.sessionId,
        projectDir: s.d.projectDir,
        title: s.d.title,
        startedAt: s.d.startedAt,
        durationMin: Number.isFinite(dur) && dur > 0 ? Math.round(dur / 60_000) : 0,
        prompts: s.turns.length,
        weightedTokens: s.weighted,
        totalTokens: s.total,
        peakContext: peak,
        tokensPerPrompt: Math.round(ratio(s.weighted, s.turns.length)),
        findings: s.d.findings.length,
      };
    })
    .sort((a, b) => b.weightedTokens - a.weightedTokens)
    .slice(0, 300);

  const ins: Omit<Insights, "recommendations"> = {
    scope: { project: opts.project, days, sessions: slices.length, from: firstTs, to: lastTs },
    totals: {
      totalTokens: totalOf(usage),
      weightedTokens: weighted,
      llmCalls: allLlm.length,
      toolCalls: allTools.length,
      subagentRuns: allAgents.length,
      prompts: allTurns.length,
      activeHours: Math.round((activeMs / 3_600_000) * 10) / 10,
    },
    cache: {
      hitRatio: round(ratio(usage.cacheRead, usage.cacheRead + usage.cacheCreation + usage.input)),
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheCreation,
      uncachedInputTokens: usage.input,
      coldRestarts: cold.length,
      coldRestartTokens: cold.reduce((s, e) => s + e.cacheCreation, 0),
    },
    daily,
    hourOfWeek,
    models,
    tools,
    subagents,
    prompts,
    sessions,
  };

  // Observed span: from the later of (window start, first activity) to now. At least a week,
  // so "per week" never extrapolates a single busy day upwards.
  const spanStart = Math.max(from ? Date.parse(from) : 0, firstTs ? Date.parse(firstTs) : now.getTime());
  const spanDays = Math.max(7, (now.getTime() - spanStart) / 86_400_000);
  const facts: Facts = { ins, slices, coldRestarts: cold, modelSwitches: switches, midGaps, weeks: spanDays / 7 };
  const insights: Insights = { ...ins, recommendations: recommend(facts) };
  return { insights, facts };
}
