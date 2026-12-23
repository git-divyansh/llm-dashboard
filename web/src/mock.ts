// Dev aid: synthetic data used when the page is opened with ?mock=1.
// Turn-based generator so per-prompt, cross-session and recommendation views all
// have consistent numbers to render against.
import type {
  Insights,
  LimitsConfig,
  LiveActivity,
  LlmCall,
  LiveEvent,
  MergeSuggestion,
  Project,
  Recommendation,
  SessionDetail,
  SessionSummary,
  Subagent,
  ToolCall,
  Turn,
  UsageStatus,
} from "./types.ts";

let seed = 42;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const between = (a: number, b: number) => a + rnd() * (b - a);
const iso = (ms: number) => new Date(ms).toISOString();

// Claude Code folders. 2 is claude-tracker's folder before a rename (unmerged -> suggestion);
// 3 is billing-api's old folder, already merged automatically by git remote.
const FOLDERS = [
  { projectDir: "Z--Projects-claude-tracker", cwd: "Z:\\Projects\\claude-tracker", git: null as string | null },
  { projectDir: "C--work-billing-api", cwd: "C:\\work\\billing-api", git: "github.com/acme/billing" as string | null },
  { projectDir: "Z--Projects-llm-dashboard", cwd: "Z:\\Projects\\llm-dashboard", git: null as string | null },
  { projectDir: "C--work-billing-service", cwd: "C:\\work\\billing-service", git: "github.com/acme/billing" as string | null },
];
const now = Date.now();
const DAY = 86_400_000;

const PROMPTS: Record<string, string[]> = {
  tiny: ["fix it", "continue", "make tests pass", "why is this failing", "clean this up", "add types"],
  short: [
    "add a loading state to the session list",
    "the build fails on windows, look into it",
    "refactor the parser so it handles empty files",
    "write tests for the limits module",
  ],
  mid: [
    "In src/parser/index.ts the dedupe by message.id drops the second usage block. Keep the max output_tokens per id and add a test in parser.test.ts using fixtures/proj-a/sess-1.jsonl.",
    "Add GET /api/insights to src/server/server.ts. Compute it in src/analysis/insights.ts from cached SessionDetails; reuse store.ts. Return the Insights type from shared/types.ts.",
    "Update web/src/components/Timeline.tsx so clicking a turn filters rows to that turn's time window. Keep the existing highlight behavior.",
  ],
  long: [
    "Here is the plan for the insights page (see docs/API.md): 1) recommendations ranked by savings 2) daily chart 3) tools table with p90 result size 4) prompt length buckets... Implement the server side first in src/analysis/insights.ts, with unit tests against the fixtures. Constraints: no new dependencies, Node 22 strip-types, keep it pure.",
  ],
  huge: ["<pasted 4,800 chars of stack trace and log output> — what's going on here?"],
};
const CORRECTIONS = [
  "no, that's the wrong file — revert that and edit src/server/store.ts instead",
  "that's not what I meant. keep the old API",
  "undo the last change, tests were passing before",
  "wrong approach, don't add a dependency",
  "instead of mocking fs, use the fixtures folder",
];

function bucketOf(chars: number): "tiny" | "short" | "mid" | "long" | "huge" {
  return chars < 80 ? "tiny" : chars < 200 ? "short" : chars < 600 ? "mid" : chars < 2000 ? "long" : "huge";
}
const FOLLOW_CORRECTION = { tiny: 0.38, short: 0.22, mid: 0.08, long: 0.07, huge: 0.14 };

interface Def { id: string; project: number; folder: number; start: number; live: boolean; opus: boolean }

const DEFS: Def[] = (() => {
  seed = 7;
  const out: Def[] = [];
  out.push({ id: "s1", project: 0, folder: 0, start: now - 4 * 3600_000, live: true, opus: true });
  out.push({ id: "s0-billing", project: 1, folder: 1, start: now - 25 * 60_000, live: true, opus: false });
  for (let i = 0; i < 34; i++) {
    const daysAgo = Math.floor(between(0.3, 62));
    const d = new Date(now - daysAgo * DAY);
    const hour = rnd() < 0.8 ? Math.floor(between(9, 19)) : Math.floor(between(19, 24));
    d.setHours(hour, Math.floor(rnd() * 60), 0, 0);
    if (d.getDay() === 0 && rnd() < 0.7) d.setDate(d.getDate() - 2);
    const project = rnd() < 0.7 ? 0 : 1;
    const start = Math.min(d.getTime(), now - 2 * 3600_000);
    const folder = project === 0 ? (start < now - 21 * DAY ? 2 : 0) : (start < now - 30 * DAY ? 3 : 1);
    out.push({ id: `s${i + 2}-${d.getTime().toString(36).slice(-5)}`, project, folder, start, live: false, opus: rnd() < 0.65 });
  }
  return out.sort((a, b) => b.start - a.start);
})();

function build(def: Def): SessionDetail {
  seed = [...def.id].reduce((s, c) => s * 31 + c.charCodeAt(0), 17) % 2147483646 + 1;
  const llm: LlmCall[] = [];
  const tools: ToolCall[] = [];
  const agents: Subagent[] = [];
  const compactions: SessionDetail["compactions"] = [];
  const turnDraft: { t: number; chars: number; preview: string; isCorrection: boolean; hasFileRefs: boolean }[] = [];
  const mainModel = def.opus ? "claude-opus-5-5" : "claude-sonnet-5-5";
  const names = ["Read", "Read", "Read", "Bash", "Grep", "Edit", "Edit", "Glob", "Write", "mcp__github__search_code"];
  let t = def.start;
  let ctx = 16000;
  let callN = 0;
  const nTurns = def.id === "s1" ? 14 : def.live ? 4 : Math.floor(between(3, 22));
  let prevBucket: keyof typeof FOLLOW_CORRECTION | null = null;

  for (let ti = 0; ti < nTurns; ti++) {
    let cold = false;
    if (ti > 0) {
      if (!def.live && rnd() < 0.13) { t += between(8, 45) * 60_000; cold = true; }
      else t += between(20, 240) * 1000;
    }
    const isCorrection = prevBucket != null && rnd() < FOLLOW_CORRECTION[prevBucket];
    let chars: number;
    let preview: string;
    if (isCorrection) {
      preview = pick(CORRECTIONS);
      chars = preview.length;
    } else {
      const r = rnd();
      const b = r < 0.22 ? "tiny" : r < 0.5 ? "short" : r < 0.82 ? "mid" : r < 0.95 ? "long" : "huge";
      preview = pick(PROMPTS[b]);
      chars = b === "huge" ? Math.round(between(2200, 6000)) : b === "long" ? Math.round(between(620, 1800)) : b === "mid" ? Math.round(between(210, 580)) : b === "short" ? Math.round(between(80, 195)) : preview.length;
    }
    const b = bucketOf(chars);
    prevBucket = b;
    const hasFileRefs = /[\w-]+\/[\w./-]+|\.\w{2,4}\b/.test(preview);
    turnDraft.push({ t, chars, preview: preview.slice(0, 160), isCorrection, hasFileRefs });
    ctx += chars / 3.5;

    const nCalls = isCorrection ? Math.floor(between(2, 7)) : b === "tiny" ? Math.floor(between(4, 15)) : b === "huge" ? Math.floor(between(6, 16)) : Math.floor(between(3, 11));
    for (let ci = 0; ci < nCalls; ci++) {
      t += between(3000, 22000);
      ctx += between(1200, 6500);
      if (ctx > 165000) {
        compactions.push({ timestamp: iso(t), preTokens: Math.round(ctx) });
        ctx = 32000;
      }
      const coldCall = cold && ci === 0;
      const cacheRead = coldCall ? 0 : Math.round(ctx * between(0.86, 0.95));
      const usage = { input: Math.round(between(4, 60)), cacheCreation: Math.round(ctx - cacheRead), cacheRead, output: Math.round(between(90, 1600)) };
      const callId = `msg_${def.id}_${callN++}`;
      const nTools = ci === nCalls - 1 ? 0 : rnd() < 0.8 ? 1 : 2;
      const toolIds: string[] = [];
      for (let k = 0; k < nTools; k++) {
        const spawn = k === 0 && rnd() < 0.07;
        const retry = def.id === "s1" && ti === 6 && ci < 5;
        const name = spawn ? "Agent" : retry ? "Bash" : pick(names);
        const tid = `toolu_${def.id}_${callN}_${k}`;
        const dur = Math.round(between(40, name === "Bash" ? 9000 : name === "Agent" ? 1000 : 700));
        const err = retry || (name === "Bash" && rnd() < 0.12) || (name === "Edit" && rnd() < 0.06);
        let subagentId: string | null = null;
        let agentDur = 0;
        if (spawn) {
          subagentId = `agent_${def.id}_${callN}`;
          const type = rnd() < 0.55 ? "Explore" : rnd() < 0.6 ? "general-purpose" : "Plan";
          const model = type === "Explore" ? (rnd() < 0.6 ? mainModel : "claude-haiku-5-5") : mainModel;
          const sStart = t + 200;
          let st = sStart;
          const sTot = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 };
          let sctx = 11000;
          const n = Math.floor(between(type === "Explore" ? 10 : 5, type === "Explore" ? 26 : 14));
          for (let j = 0; j < n; j++) {
            st += between(1500, 6000);
            sctx += between(2000, 7000);
            const u = { input: 8, cacheCreation: Math.round(sctx * 0.18), cacheRead: Math.round(sctx * 0.82), output: Math.round(between(150, 900)) };
            sTot.input += u.input; sTot.cacheCreation += u.cacheCreation; sTot.cacheRead += u.cacheRead; sTot.output += u.output;
            const sid = `toolu_${subagentId}_${j}`;
            const sname = pick(["Read", "Read", "Grep", "Glob"]);
            llm.push({ id: `msg_${subagentId}_${j}`, timestamp: iso(st), model, agentId: subagentId, usage: u, contextTokens: Math.round(sctx), stopReason: "tool_use", toolUseIds: [sid] });
            tools.push({ id: sid, name: sname, agentId: subagentId, timestamp: iso(st + 100), inputSummary: sname === "Read" ? `src/parser/file${j}.ts` : `pattern: "parse${j}"`, inputKey: `${sname}${j}`, resultTimestamp: iso(st + 400), durationMs: 300, isError: false, resultChars: Math.round(between(500, sname === "Read" ? 26000 : 6000)), attributedTokens: Math.round(between(1500, 9000)), subagentId: null });
          }
          agentDur = st - sStart;
          const total = sTot.input + sTot.cacheCreation + sTot.cacheRead + sTot.output;
          agents.push({ agentId: subagentId, agentType: type, description: pick(["Find where usage is deduped", "Map the server routes", "Survey test fixtures", "Locate cache handling"]), model, parentToolUseId: tid, startedAt: iso(sStart), endedAt: iso(st), usage: sTot, totalTokens: total, llmCalls: n, toolCalls: n });
        }
        toolIds.push(tid);
        const rc = name === "Agent" ? between(600, 5000) : name === "Read" ? (rnd() < 0.15 ? between(20000, 60000) : between(800, 12000)) : name === "Bash" ? between(200, 9000) : between(100, 4000);
        tools.push({
          id: tid, name, agentId: null, timestamp: iso(t + 50),
          inputSummary: name === "Bash" ? (retry ? "npm test -- --watch=false" : pick(["git status", "npm run build", "npx tsc --noEmit"])) : name === "Agent" ? "Investigate module" : name.startsWith("mcp") ? 'query: "insights"' : `src/components/File${callN}.tsx`,
          inputKey: retry ? "bash-npm-test" : `${name}-${callN}-${k}`,
          resultTimestamp: iso(t + 50 + (agentDur || dur)), durationMs: agentDur || dur, isError: err,
          resultChars: Math.round(rc), attributedTokens: Math.round(name === "Read" ? rc / 3.2 + between(300, 2000) : between(400, 7000)), subagentId,
        });
      }
      llm.push({ id: callId, timestamp: iso(t), model: mainModel, agentId: null, usage, contextTokens: Math.round(ctx), stopReason: nTools ? "tool_use" : "end_turn", toolUseIds: toolIds });
    }
  }
  llm.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  tools.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // ---- turns
  const end = Math.max(...llm.map((c) => Date.parse(c.timestamp)), ...tools.map((x) => Date.parse(x.resultTimestamp ?? x.timestamp)));
  const turns: Turn[] = turnDraft.map((d, i) => {
    const from = d.t;
    const to = i + 1 < turnDraft.length ? turnDraft[i + 1].t : end + 1;
    const inT = (s: string) => { const x = Date.parse(s); return x >= from && x < to; };
    const calls = llm.filter((c) => inT(c.timestamp));
    const tl = tools.filter((x) => inT(x.timestamp));
    const main = calls.filter((c) => c.agentId === null);
    const last = Math.max(from, ...calls.map((c) => Date.parse(c.timestamp)), ...tl.map((x) => Date.parse(x.resultTimestamp ?? x.timestamp)));
    return {
      index: i,
      timestamp: iso(from),
      promptChars: d.chars,
      promptPreview: d.preview,
      isCorrection: d.isCorrection,
      hasFileRefs: d.hasFileRefs,
      llmCalls: calls.length,
      toolCalls: tl.length,
      subagents: tl.filter((x) => x.subagentId).length,
      weightedTokens: calls.reduce((s, c) => s + c.usage.input + c.usage.cacheCreation + c.usage.output, 0),
      totalTokens: calls.reduce((s, c) => s + c.usage.input + c.usage.cacheCreation + c.usage.cacheRead + c.usage.output, 0),
      contextStart: main[0]?.contextTokens ?? 0,
      contextEnd: main[main.length - 1]?.contextTokens ?? 0,
      durationMs: last - from,
      errors: tl.filter((x) => x.isError).length,
    };
  });

  const usage = llm.reduce((s, c) => ({ input: s.input + c.usage.input, cacheCreation: s.cacheCreation + c.usage.cacheCreation, cacheRead: s.cacheRead + c.usage.cacheRead, output: s.output + c.usage.output }), { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 });
  const totalTokens = usage.input + usage.cacheCreation + usage.cacheRead + usage.output;
  const statMap = new Map<string, SessionDetail["toolStats"][number]>();
  for (const tc of tools) {
    const s = statMap.get(tc.name) ?? { name: tc.name, calls: 0, errors: 0, attributedTokens: 0, resultChars: 0 };
    s.calls++; s.errors += tc.isError ? 1 : 0; s.attributedTokens += tc.attributedTokens; s.resultChars += tc.resultChars;
    statMap.set(tc.name, s);
  }
  const bigAgent = [...agents].sort((a, b) => b.totalTokens - a.totalTokens)[0];
  const errIds = tools.filter((x) => x.isError && x.inputKey === "bash-npm-test").map((x) => x.id);
  const peak = Math.max(...llm.filter((c) => !c.agentId).map((c) => c.contextTokens));
  const proj = FOLDERS[def.folder];
  const findings: SessionDetail["findings"] = [];
  if (bigAgent && bigAgent.totalTokens / totalTokens > 0.15) findings.push({ kind: "expensive", severity: "high", title: `Subagent '${bigAgent.agentType}' used ${Math.round((bigAgent.totalTokens / totalTokens) * 100)}% of tokens`, detail: "Most of its tokens are cache reads from re-reading large files.", suggestion: "Give the subagent narrower file globs or use Grep before Read.", refs: [bigAgent.agentId, bigAgent.parentToolUseId ?? ""] });
  if (peak > 120000) findings.push({ kind: "context-bloat", severity: "warn", title: `Context hit ${Math.round(peak / 1000)}k${compactions.length ? " before compaction" : ""}`, detail: "Large tool results (Read of big files) stay in context for every later call.", suggestion: "Read with offset/limit, or delegate exploration to a subagent.", refs: tools.filter((x) => x.resultChars > 25000).slice(0, 5).map((x) => x.id) });
  if (errIds.length) findings.push({ kind: "retry-loop", severity: "high", title: `Bash 'npm test' failed ${errIds.length} times in a row`, detail: "The same command was retried with identical input.", suggestion: "Read the error output and fix the cause before re-running.", refs: errIds });
  return {
    sessionId: def.id, projectDir: proj.projectDir, cwd: proj.cwd,
    title: turnDraft[0].preview.slice(0, 120),
    startedAt: iso(def.start), endedAt: iso(end), models: [...new Set(llm.map((c) => c.model))],
    usage, totalTokens, llmCalls: llm.length, toolCalls: tools.length, subagents: agents.length,
    peakContextTokens: peak, isLive: def.live, version: "2.1.0",
    activity: null,
    reported: def.live || rnd() < 0.5 ? {
      totalCostUSD: Math.round((usage.input * 15 + usage.cacheCreation * 18.75 + usage.cacheRead * 1.5 + usage.output * 75) / 1e4) / 100,
      byModel: [{ model: mainModel, input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheCreation: usage.cacheCreation }],
      windowStart: iso(def.start), windowEnd: iso(end),
      parsedInWindow: Math.round((usage.input + usage.cacheCreation + usage.output) * 0.97),
    } : null,
    llm, tools, agents, compactions, findings, turns,
    toolStats: [...statMap.values()].sort((a, b) => b.attributedTokens - a.attributedTokens),
  };
}

const cache = new Map<string, SessionDetail>();
function detail(def: Def): SessionDetail {
  let d = cache.get(def.id);
  if (!d) { d = build(def); cache.set(def.id, d); }
  return d;
}

const summary = (d: SessionDetail): SessionSummary => {
  const { llm: _l, tools: _t, agents: _a, compactions: _c, findings: _f, toolStats: _s, turns: _u, ...rest } = d;
  return { ...rest, activity: mockActivity(d) };
};

// ---- live activity simulation (phases of 12s for s1; s0 waits for the user)
const PHASE = 12_000;
const S1_PHASES: Omit<LiveActivity, "since" | "turnIndex" | "turnTokens" | "turnToolCalls">[] = [
  { state: "thinking", label: null, detail: null, agentId: null, runningTools: [] },
  { state: "tool", label: "Bash", detail: "npm test -- --watch=false", agentId: null, runningTools: [{ id: "toolu_live_bash", name: "Bash", inputSummary: "npm test -- --watch=false", since: "", agentId: null }] },
  { state: "subagent", label: "Explore", detail: "Find where usage is deduped", agentId: "agent_live", runningTools: [
    { id: "toolu_live_agent", name: "Agent", inputSummary: "Explore: Find where usage is deduped", since: "", agentId: null },
    { id: "toolu_live_grep", name: "Grep", inputSummary: 'pattern: "message.id"', since: "", agentId: "agent_live" },
  ] },
  { state: "tool", label: "Edit", detail: "src/parser/index.ts", agentId: null, runningTools: [{ id: "toolu_live_edit", name: "Edit", inputSummary: "src/parser/index.ts", since: "", agentId: null }] },
];
const turnStart = now;

function mockActivity(d: SessionDetail): LiveActivity | null {
  if (!d.isLive) return null;
  const t = Date.now();
  if (d.sessionId !== "s1") {
    const last = d.turns[d.turns.length - 1];
    return { state: "waiting-user", label: null, detail: null, agentId: null, since: iso(now - 95_000), turnIndex: last?.index ?? null, turnTokens: last?.weightedTokens ?? 0, turnToolCalls: last?.toolCalls ?? 0, runningTools: [] };
  }
  const k = Math.max(0, Math.floor((t - turnStart) / PHASE));
  const since = iso(turnStart + k * PHASE);
  const ph = S1_PHASES[k % S1_PHASES.length];
  const secs = Math.max(0, (t - turnStart) / 1000);
  return {
    ...ph,
    since,
    runningTools: ph.runningTools.map((r, i) => ({ ...r, since: iso(Date.parse(since) + i * 1500) })),
    turnIndex: d.turns.length - 1,
    turnTokens: Math.round(18_000 + secs * 1150),
    turnToolCalls: 3 + Math.floor(secs / 4),
  };
}

let advanceN = 0;
/** Append one LLM call + tool call to the live session, as if Claude Code wrote new log lines. */
export function mockAdvance(): LiveEvent | null {
  const def = DEFS.find((x) => x.id === "s1");
  if (!def) return null;
  const d = detail(def);
  const t = Date.now();
  const n = advanceN++;
  const lastMain = [...d.llm].reverse().find((c) => !c.agentId);
  const ctx = Math.min(190_000, (lastMain?.contextTokens ?? 40_000) + 1800 + (n % 5) * 400);
  const usage = { input: 12, cacheCreation: 2100 + (n % 3) * 500, cacheRead: ctx - 2100, output: 260 + (n % 4) * 180 };
  const ph = S1_PHASES[Math.max(0, Math.floor((t - turnStart) / PHASE)) % S1_PHASES.length];
  const name = ph.state === "tool" && ph.label ? ph.label : ["Read", "Grep", "Bash"][n % 3];
  const tid = `toolu_live_${n}`;
  const call: LlmCall = { id: `msg_live_${n}`, timestamp: iso(t - 800), model: d.models[0] ?? "claude-opus-5-5", agentId: null, usage, contextTokens: ctx, stopReason: "tool_use", toolUseIds: [tid] };
  const tool: ToolCall = {
    id: tid, name, agentId: null, timestamp: iso(t - 600),
    inputSummary: name === "Bash" ? "npm test -- --watch=false" : name === "Edit" ? "src/parser/index.ts" : name === "Grep" ? 'pattern: "message.id"' : `src/parser/live${n}.ts`,
    inputKey: `live-${n}`, resultTimestamp: iso(t - 100), durationMs: 500, isError: false, resultChars: 1200 + (n % 7) * 900,
    attributedTokens: 900 + (n % 5) * 700, subagentId: null,
  };
  const u = { input: d.usage.input + usage.input, cacheCreation: d.usage.cacheCreation + usage.cacheCreation, cacheRead: d.usage.cacheRead + usage.cacheRead, output: d.usage.output + usage.output };
  const turns = d.turns.map((x, i) => (i === d.turns.length - 1 ? { ...x, llmCalls: x.llmCalls + 1, toolCalls: x.toolCalls + 1, weightedTokens: x.weightedTokens + usage.input + usage.cacheCreation + usage.output, totalTokens: x.totalTokens + usage.input + usage.cacheCreation + usage.cacheRead + usage.output, contextEnd: ctx } : x));
  cache.set(def.id, {
    ...d, llm: [...d.llm, call], tools: [...d.tools, tool], turns, usage: u,
    totalTokens: u.input + u.cacheCreation + u.cacheRead + u.output,
    llmCalls: d.llmCalls + 1, toolCalls: d.toolCalls + 1, endedAt: iso(t),
    peakContextTokens: Math.max(d.peakContextTokens, ctx),
  });
  return { type: "session-updated", sessionId: def.id, projectDir: FOLDERS[def.folder].projectDir };
}

// ---- projects: grouping, manual merges, suggestions
const manual: Record<string, string> = {};
const dismissed: string[] = [];
const autoKey = (f: (typeof FOLDERS)[number]) => (f.git ? `git:${f.git}` : `dir:${f.projectDir}`);
const groupKey = (f: (typeof FOLDERS)[number]) => manual[f.projectDir] ?? autoKey(f);
const baseName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;

function dirsOf(projectId: string | null): Set<string> | null {
  if (!projectId) return null;
  return new Set(FOLDERS.filter((f) => groupKey(f) === projectId || f.projectDir === projectId).map((f) => f.projectDir));
}

export function mockProjects(): Project[] {
  const groups = new Map<string, number[]>();
  FOLDERS.forEach((f, i) => groups.set(groupKey(f), [...(groups.get(groupKey(f)) ?? []), i]));
  const out: Project[] = [];
  for (const [id, idx] of groups) {
    const mine = DEFS.filter((d) => idx.includes(d.folder));
    const last = (i: number) => Math.max(0, ...DEFS.filter((d) => d.folder === i).map((d) => d.start));
    const ordered = [...idx].sort((a, b) => last(b) - last(a));
    const primary = FOLDERS[ordered[0]];
    out.push({
      id, name: baseName(primary.cwd), projectDir: primary.projectDir,
      projectDirs: ordered.map((i) => FOLDERS[i].projectDir), cwd: primary.cwd, cwds: ordered.map((i) => FOLDERS[i].cwd),
      mergedBy: idx.length === 1 ? "single" : idx.some((i) => manual[FOLDERS[i].projectDir]) ? "manual" : "git-remote",
      sessions: mine.length, lastActivity: mine.length ? detail(mine[0]).endedAt : null, isLive: mine.some((d) => d.live),
    });
  }
  return out.sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
}
export function mockSessions(project: string | null): SessionSummary[] {
  const dirs = dirsOf(project);
  return DEFS.filter((d) => !dirs || dirs.has(FOLDERS[d.folder].projectDir)).map((d) => summary(detail(d)));
}
export function mockSuggestions(): MergeSuggestion[] {
  const a = groupKey(FOLDERS[0]);
  const b = groupKey(FOLDERS[2]);
  if (a === b || dismissed.includes([a, b].sort().join("|"))) return [];
  return [{ projectIds: [a, b], reason: "same parent folder and similar name; Z:\\Projects\\llm-dashboard no longer exists and its last session ends where claude-tracker's first begins", confidence: "medium" }];
}
export function mockMerge(into: string, dirs: string[]): void {
  for (const d of dirs) manual[d] = into;
}
export function mockUnmerge(dir: string): void {
  if (manual[dir]) delete manual[dir];
  else manual[dir] = `alias:${dir}`;
}
export function mockDismiss(ids: string[]): void {
  dismissed.push([...ids].sort().join("|"));
}
export function mockSession(id: string): SessionDetail {
  const def = DEFS.find((x) => x.id === id);
  if (!def) throw new Error("404 Not Found");
  const d = detail(def);
  return { ...d, activity: mockActivity(d) };
}

// ---------- insights

const W = (u: { input: number; cacheCreation: number; output: number }) => u.input + u.cacheCreation + u.output;
const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const p90 = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
};

export function mockInsights(project: string | null, days: number): Insights {
  const since = now - days * DAY;
  const dirs = dirsOf(project);
  const ds = DEFS.filter((d) => (!dirs || dirs.has(FOLDERS[d.folder].projectDir)) && d.start >= since).map(detail);
  const allLlm = ds.flatMap((d) => d.llm);
  const allTools = ds.flatMap((d) => d.tools);
  const allAgents = ds.flatMap((d) => d.agents.map((a) => ({ a, d })));
  const allTurns = ds.flatMap((d) => d.turns.map((t) => ({ t, d })));
  const weeks = Math.max(1, days / 7);

  const sumU = allLlm.reduce((s, c) => ({ input: s.input + c.usage.input, cw: s.cw + c.usage.cacheCreation, cr: s.cr + c.usage.cacheRead, out: s.out + c.usage.output }), { input: 0, cw: 0, cr: 0, out: 0 });

  // cold restarts: first main call after a >5 min gap that rewrote most of the context
  let coldRestarts = 0;
  let coldRestartTokens = 0;
  const coldSessions = new Map<string, number>();
  for (const d of ds) {
    const main = d.llm.filter((c) => !c.agentId);
    for (let i = 1; i < main.length; i++) {
      const gap = Date.parse(main[i].timestamp) - Date.parse(main[i - 1].timestamp);
      if (gap > 5 * 60_000 && main[i].usage.cacheCreation > 0.6 * main[i].contextTokens) {
        coldRestarts++;
        coldRestartTokens += main[i].usage.cacheCreation;
        coldSessions.set(d.sessionId, (coldSessions.get(d.sessionId) ?? 0) + main[i].usage.cacheCreation);
      }
    }
  }

  const daily: Insights["daily"] = [];
  for (let i = days - 1; i >= 0; i--) {
    const k = dayKey(now - i * DAY);
    const calls = allLlm.filter((c) => dayKey(Date.parse(c.timestamp)) === k);
    const cr = calls.reduce((s, c) => s + c.usage.cacheRead, 0);
    const den = calls.reduce((s, c) => s + c.usage.cacheRead + c.usage.cacheCreation + c.usage.input, 0);
    daily.push({
      date: k,
      weightedTokens: calls.reduce((s, c) => s + W(c.usage), 0),
      totalTokens: calls.reduce((s, c) => s + W(c.usage) + c.usage.cacheRead, 0),
      sessions: ds.filter((d) => d.startedAt && dayKey(Date.parse(d.startedAt)) === k).length,
      prompts: allTurns.filter(({ t }) => dayKey(Date.parse(t.timestamp)) === k).length,
      cacheHitRatio: den ? cr / den : 0,
    });
  }

  const how = new Map<string, number>();
  for (const c of allLlm) {
    const d = new Date(c.timestamp);
    const k = `${d.getDay()}:${d.getHours()}`;
    how.set(k, (how.get(k) ?? 0) + W(c.usage));
  }
  const hourOfWeek = [...how].map(([k, v]) => { const [dow, hour] = k.split(":").map(Number); return { dow, hour, weightedTokens: v }; });

  const totalW = allLlm.reduce((s, c) => s + W(c.usage), 0) || 1;
  const mm = new Map<string, Insights["models"][number]>();
  for (const c of allLlm) {
    const m = mm.get(c.model) ?? { model: c.model, calls: 0, weightedTokens: 0, share: 0, mainCalls: 0, subagentCalls: 0 };
    m.calls++; m.weightedTokens += W(c.usage);
    if (c.agentId) m.subagentCalls++; else m.mainCalls++;
    mm.set(c.model, m);
  }
  const models = [...mm.values()].map((m) => ({ ...m, share: m.weightedTokens / totalW })).sort((a, b) => b.weightedTokens - a.weightedTokens);

  const totalAttr = allTools.reduce((s, x) => s + x.attributedTokens, 0) || 1;
  const tm = new Map<string, ToolCall[]>();
  for (const x of allTools) tm.set(x.name, [...(tm.get(x.name) ?? []), x]);
  const toolsAgg = [...tm].map(([name, xs]) => {
    const attr = xs.reduce((s, x) => s + x.attributedTokens, 0);
    return { name, calls: xs.length, errorRate: xs.filter((x) => x.isError).length / xs.length, attributedTokens: attr, share: attr / totalAttr, avgResultChars: xs.reduce((s, x) => s + x.resultChars, 0) / xs.length, p90ResultChars: p90(xs.map((x) => x.resultChars)) };
  }).sort((a, b) => b.attributedTokens - a.attributedTokens);

  const toolById = new Map(allTools.map((x) => [x.id, x]));
  const am = new Map<string, typeof allAgents>();
  for (const x of allAgents) am.set(x.a.agentType, [...(am.get(x.a.agentType) ?? []), x]);
  const subagents = [...am].map(([agentType, xs]) => {
    const tot = xs.reduce((s, { a }) => s + a.totalTokens, 0);
    return {
      agentType, runs: xs.length, totalTokens: tot, avgTokens: tot / xs.length,
      avgToolCalls: xs.reduce((s, { a }) => s + a.toolCalls, 0) / xs.length,
      avgDurationMs: xs.reduce((s, { a }) => s + (a.startedAt && a.endedAt ? Date.parse(a.endedAt) - Date.parse(a.startedAt) : 0), 0) / xs.length,
      returnedChars: xs.reduce((s, { a }) => s + (toolById.get(a.parentToolUseId ?? "")?.resultChars ?? 0), 0) / xs.length,
      models: [...new Set(xs.map(({ a }) => a.model ?? "unknown"))],
    };
  }).sort((a, b) => b.totalTokens - a.totalTokens);

  const BUCKETS = [
    { label: "< 80", minChars: 0, maxChars: 80 },
    { label: "80–200", minChars: 80, maxChars: 200 },
    { label: "200–600", minChars: 200, maxChars: 600 },
    { label: "600–2k", minChars: 600, maxChars: 2000 },
    { label: "2k+", minChars: 2000, maxChars: null },
  ];
  const nextIsCorrection = new Map<string, boolean>();
  for (const d of ds) d.turns.forEach((t, i) => nextIsCorrection.set(`${d.sessionId}:${t.index}`, !!d.turns[i + 1]?.isCorrection));
  const buckets = BUCKETS.map((b) => {
    const xs = allTurns.filter(({ t }) => t.promptChars >= b.minChars && (b.maxChars == null || t.promptChars < b.maxChars));
    const n = xs.length || 1;
    return {
      ...b, prompts: xs.length,
      avgWeightedTokens: xs.reduce((s, { t }) => s + t.weightedTokens, 0) / n,
      avgToolCalls: xs.reduce((s, { t }) => s + t.toolCalls, 0) / n,
      correctionFollowRate: xs.filter(({ t, d }) => nextIsCorrection.get(`${d.sessionId}:${t.index}`)).length / n,
    };
  });
  const chars = allTurns.map(({ t }) => t.promptChars).sort((a, b) => a - b);

  const sessions: Insights["sessions"] = ds.map((d) => {
    const w = W({ input: d.usage.input, cacheCreation: d.usage.cacheCreation, output: d.usage.output });
    return {
      sessionId: d.sessionId, projectDir: d.projectDir, title: d.title, startedAt: d.startedAt,
      durationMin: d.startedAt && d.endedAt ? (Date.parse(d.endedAt) - Date.parse(d.startedAt)) / 60000 : 0,
      prompts: d.turns.length, weightedTokens: w, totalTokens: d.totalTokens, peakContext: d.peakContextTokens,
      tokensPerPrompt: w / Math.max(1, d.turns.length), findings: d.findings.length,
    };
  });

  // ---- recommendations (templated from the numbers above)
  const recs: Recommendation[] = [];
  const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
  const pct = (f: number) => `${Math.round(f * 100)}%`;
  const exploreBig = allAgents.filter(({ a }) => a.agentType === "Explore" && a.model && !a.model.includes("haiku"));
  if (exploreBig.length >= 2) {
    const w = exploreBig.reduce((s, { a }) => s + W(a.usage), 0);
    const allExplore = allAgents.filter(({ a }) => a.agentType === "Explore").length;
    recs.push({
      id: "subagent-model", category: "subagents", impact: "high",
      title: "Run Explore subagents on Haiku",
      evidence: `${exploreBig.length} of ${allExplore} Explore runs used ${[...new Set(exploreBig.map(({ a }) => a.model!.replace(/^claude-/, "").replace(/-\d.*$/, "")))].join("/")}, spending ${fmt(w)} weighted tokens to return ~${fmt(subagents.find((s) => s.agentType === "Explore")?.returnedChars ?? 0)} chars each.`,
      action: "Set `model: haiku` in .claude/agents/explore.md (or ask for “a Haiku Explore agent”). Search and file-mapping rarely need a frontier model.",
      estSavingsTokens: Math.round((w * 0.7) / weeks), sessionIds: [...new Set(exploreBig.map(({ d }) => d.sessionId))].slice(0, 3),
    });
  }
  const tiny = buckets[0];
  const mid = buckets[2];
  if (tiny.prompts >= 5 && tiny.correctionFollowRate > mid.correctionFollowRate * 1.5) {
    const corrTurns = allTurns.filter(({ t }) => t.isCorrection);
    const w = corrTurns.reduce((s, { t }) => s + t.weightedTokens, 0);
    recs.push({
      id: "prompt-specificity", category: "prompting", impact: "high",
      title: "Name the file and the expected result in your prompt",
      evidence: `Prompts under 80 chars were followed by a correction ${pct(tiny.correctionFollowRate)} of the time, vs ${pct(mid.correctionFollowRate)} for 200–600 chars. ${corrTurns.length} correction turns cost ${fmt(w)} weighted tokens.`,
      action: "Write 1–3 sentences: which file(s), what to change, how to verify (test or command). Use @path to attach the file instead of letting the agent search.",
      estSavingsTokens: Math.round((w * 0.5) / weeks), sessionIds: [...new Set(corrTurns.map(({ d }) => d.sessionId))].slice(0, 3),
    });
  }
  if (coldRestarts >= 2) {
    recs.push({
      id: "cache-cold-restarts", category: "cache", impact: coldRestartTokens / weeks > 400_000 ? "high" : "medium",
      title: "Start a fresh session after breaks longer than 5 minutes",
      evidence: `${coldRestarts} prompts after an idle gap re-wrote ${fmt(coldRestartTokens)} tokens to the cache (the prompt cache expires after ~5 min).`,
      action: "After a break, run /clear and paste a 3-line summary, or /compact before you step away so the rewrite is small.",
      estSavingsTokens: Math.round((coldRestartTokens * 0.6) / weeks), sessionIds: [...coldSessions].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 3),
    });
  }
  const read = toolsAgg.find((x) => x.name === "Read");
  if (read && read.p90ResultChars > 10000) {
    const bigReads = allTools.filter((x) => x.name === "Read" && x.resultChars > 20000);
    const w = bigReads.reduce((s, x) => s + x.attributedTokens, 0);
    recs.push({
      id: "large-reads", category: "tools", impact: "medium",
      title: "Read large files in slices",
      evidence: `Read is ${pct(read.share)} of tool-attributed tokens. p90 result is ${fmt(read.p90ResultChars)} chars; ${bigReads.length} reads returned over 20k chars.`,
      action: "Ask for Grep first, then Read with offset/limit. Add to CLAUDE.md: “Never read files over 500 lines whole.”",
      estSavingsTokens: Math.round((w * 0.5) / weeks), sessionIds: [...new Set(bigReads.map((x) => ds.find((d) => d.tools.includes(x))!.sessionId))].slice(0, 3),
    });
  }
  const bash = toolsAgg.find((x) => x.name === "Bash");
  if (bash && bash.errorRate > 0.08) {
    const failing = ds.filter((d) => d.tools.some((x) => x.name === "Bash" && x.isError));
    recs.push({
      id: "bash-errors", category: "tools", impact: "low",
      title: "Put the exact build/test commands in CLAUDE.md",
      evidence: `${pct(bash.errorRate)} of ${bash.calls} Bash calls failed. Each failure adds its output to context and usually a retry.`,
      action: "List the working commands (e.g. `npm test -- --watch=false`) in CLAUDE.md so the agent doesn't guess.",
      estSavingsTokens: Math.round((bash.attributedTokens * bash.errorRate) / weeks), sessionIds: failing.map((d) => d.sessionId).slice(0, 3),
    });
  }
  const bloated = sessions.filter((s) => s.peakContext > 140_000);
  if (bloated.length) {
    const rest = sessions.filter((s) => s.peakContext <= 140_000);
    const avg = (xs: typeof sessions) => xs.reduce((s, x) => s + x.tokensPerPrompt, 0) / Math.max(1, xs.length);
    recs.push({
      id: "long-sessions", category: "context", impact: "medium",
      title: "Split long sessions before context passes ~120k",
      evidence: `${bloated.length} sessions peaked above 140k context. Their prompts cost ${(avg(bloated) / Math.max(1, avg(rest))).toFixed(1)}× more on average than the rest.`,
      action: "One task per session. When a task is done, /clear. Use /compact with a focus hint if you need to continue.",
      estSavingsTokens: Math.round((bloated.reduce((s, x) => s + x.weightedTokens, 0) * 0.2) / weeks), sessionIds: bloated.sort((a, b) => b.peakContext - a.peakContext).map((s) => s.sessionId).slice(0, 3),
    });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  recs.sort((a, b) => rank[a.impact] - rank[b.impact] || (b.estSavingsTokens ?? 0) - (a.estSavingsTokens ?? 0));

  const starts = ds.map((d) => d.startedAt!).sort();
  return {
    scope: { project, days, sessions: ds.length, from: starts[0] ?? null, to: ds.length ? ds.map((d) => d.endedAt!).sort().at(-1)! : null },
    totals: {
      totalTokens: sumU.input + sumU.cw + sumU.cr + sumU.out, weightedTokens: sumU.input + sumU.cw + sumU.out,
      llmCalls: allLlm.length, toolCalls: allTools.length, subagentRuns: allAgents.length, prompts: allTurns.length,
      activeHours: ds.reduce((s, d) => s + (Date.parse(d.endedAt!) - Date.parse(d.startedAt!)), 0) / 3600_000,
    },
    cache: { hitRatio: sumU.cr / Math.max(1, sumU.cr + sumU.cw + sumU.input), cacheReadTokens: sumU.cr, cacheWriteTokens: sumU.cw, uncachedInputTokens: sumU.input, coldRestarts, coldRestartTokens },
    daily, hourOfWeek, models, tools: toolsAgg, subagents,
    prompts: {
      count: allTurns.length, medianChars: chars[Math.floor(chars.length / 2)] ?? 0,
      correctionRate: allTurns.filter(({ t }) => t.isCorrection).length / Math.max(1, allTurns.length),
      fileRefRate: allTurns.filter(({ t }) => t.hasFileRefs).length / Math.max(1, allTurns.length),
      buckets,
    },
    sessions,
    recommendations: recs,
  };
}

let limits: LimitsConfig = { sessionWindowTokens: 4_000_000, sessionWindowHours: 5, weeklyTokens: null, weekStartsOn: 1 };
export function mockUsage(): UsageStatus {
  return {
    config: limits, windowUsed: 2_840_000, windowStartedAt: new Date(now - 2 * 3600000).toISOString(),
    windowResetsAt: new Date(now + 3 * 3600000).toISOString(), weekUsed: 12_400_000,
    weekResetsAt: new Date(now + 3 * 86400000).toISOString(),
    countingRule: "weighted tokens = input + cacheCreation + output (cache reads excluded)",
    plan: mockPlan(),
  };
}
/** ?mock=1&plan=0 -> no plan data; &plan=stale -> stale capture. */
function mockPlan(): UsageStatus["plan"] {
  const mode = new URLSearchParams(location.search).get("plan");
  if (mode === "0") return null;
  const stale = mode === "stale";
  return {
    capturedAt: new Date(Date.now() - (stale ? 3 * 3600_000 : 40_000)).toISOString(),
    fiveHour: { usedPercentage: 63, resetsAt: new Date(now + 2 * 3600000 + 12 * 60000).toISOString() },
    sevenDay: { usedPercentage: 28, resetsAt: new Date(now + 3 * 86400000).toISOString() },
    stale,
  };
}
export function mockPutLimits(p: Partial<LimitsConfig>): UsageStatus {
  limits = { ...limits, ...p };
  return mockUsage();
}
