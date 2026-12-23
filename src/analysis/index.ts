// Deterministic "why" rules over a parsed session. No LLM calls.
// Order of output: expensive, then context-bloat, then retry-loop;
// within a kind, high before warn before info.
import type { Finding, SessionDetail, ToolCall } from "../shared/types.ts";
import { attributeTools, callsByAgent } from "../parser/attribution.ts";

export const THRESHOLDS = {
  shareWarn: 0.25,
  shareHigh: 0.5,
  jumpWarn: 20_000,
  jumpHigh: 50_000,
  /** Near-limit thresholds for 200k-context models. */
  contextWarn: 150_000,
  contextHigh: 180_000,
  /** For 1M-context models: fraction of the window. */
  contextWarnPct1M: 0.6,
  contextHighPct1M: 0.8,
  repeatWarn: 3,
  repeatHigh: 5,
  errorRunWarn: 3,
  errorRunHigh: 5,
  maxJumpFindings: 3,
  repeatWindow: 10,
};

const MUTATING_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const OBSERVATION_RE = /"action":"(screenshot|wait|zoom|scroll)"/;

const SEV_RANK = { high: 0, warn: 1, info: 2 } as const;
const KIND_RANK = { expensive: 0, "context-bloat": 1, "retry-loop": 2 } as const;

const pct = (x: number) => `${Math.round(x * 100)}%`;
const fmt = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));

/**
 * Context window of a session: 1M if any model id carries "[1m]" or any call
 * already sent more than 200k tokens of context (impossible on a 200k model), else 200k.
 */
export function contextWindowOf(d: Pick<SessionDetail, "models" | "llm">): number {
  if (d.models.some((m) => m.toLowerCase().includes("[1m]"))) return 1_000_000;
  if (d.llm.some((c) => c.contextTokens > 200_000 || c.model.toLowerCase().includes("[1m]"))) return 1_000_000;
  return 200_000;
}

/** Peak-context thresholds scaled to the window. */
export function contextLimits(window: number): { warn: number; high: number } {
  if (window > 200_000)
    return { warn: window * THRESHOLDS.contextWarnPct1M, high: window * THRESHOLDS.contextHighPct1M };
  return { warn: THRESHOLDS.contextWarn, high: THRESHOLDS.contextHigh };
}

export function toolSuggestion(name: string): string {
  if (name === "Read")
    return "Use Grep to find the relevant lines first, then Read with offset/limit instead of whole files.";
  if (name === "Bash" || name === "PowerShell")
    return "Trim command output: pipe through head/tail or grep, use quiet flags, and avoid dumping whole logs or files.";
  if (name === "Grep")
    return "Narrow the pattern or path, use files_with_matches or head_limit before asking for full content.";
  if (name === "Glob") return "Use a narrower glob (specific folder or extension) so fewer paths come back.";
  if (name === "WebFetch" || name === "WebSearch")
    return "Ask the fetch for a targeted summary instead of the whole page, and fetch fewer pages.";
  if (name === "Agent" || name === "Task")
    return "Delegate less often, or give subagents narrower tasks with a short report format.";
  if (name.startsWith("mcp__"))
    return "Request fewer fields/rows from this MCP tool (filters, pagination, limits) so results stay small.";
  return "Make the calls return less data (filters, limits) or call this tool less often.";
}

function agentLabel(d: SessionDetail, agentId: string | null): string {
  if (!agentId) return "main thread";
  const a = d.agents.find((x) => x.agentId === agentId);
  return a ? `subagent '${a.agentType}'${a.description ? ` (${a.description})` : ""}` : `subagent ${agentId}`;
}

function sevForShare(share: number): Finding["severity"] | null {
  if (share > THRESHOLDS.shareHigh) return "high";
  if (share > THRESHOLDS.shareWarn) return "warn";
  return null;
}

function expensive(d: SessionDetail): Finding[] {
  const total = d.totalTokens;
  if (total <= 0) return [];
  type Cand = { share: number; tokens: number; finding: (sev: Finding["severity"]) => Finding };
  const cands: Cand[] = [];

  for (const a of d.agents) {
    if (a.totalTokens <= 0) continue;
    const share = a.totalTokens / total;
    const peak = d.llm.filter((c) => c.agentId === a.agentId).reduce((m, c) => Math.max(m, c.contextTokens), 0);
    cands.push({
      share,
      tokens: a.totalTokens,
      finding: (severity) => ({
        kind: "expensive",
        severity,
        title: `Subagent '${a.agentType}'${a.description ? ` (${a.description})` : ""} used ${pct(share)} of tokens`,
        detail:
          `${fmt(a.totalTokens)} tokens over ${a.llmCalls} LLM calls and ${a.toolCalls} tool calls ` +
          `(peak context ${fmt(peak)}). Every call re-sends the subagent's growing context, so long subagent runs add up fast.`,
        suggestion:
          "Give this subagent a narrower prompt (exact files/paths, a clear stop condition, a short report format), " +
          "or do small lookups directly with Grep/Read instead of delegating.",
        refs: [a.agentId, ...(a.parentToolUseId ? [a.parentToolUseId] : [])],
      }),
    });
  }

  // Tools: output share + context growth carried over all later calls in the same agent.
  const attr = attributeTools(d.llm, d.tools);
  const byName = new Map<string, { tokens: number; calls: ToolCall[]; chars: number }>();
  for (const t of d.tools) {
    const a = attr.get(t.id);
    const cost = a ? a.output + a.growth * Math.max(1, a.carriedCalls) : 0;
    let e = byName.get(t.name);
    if (!e) byName.set(t.name, (e = { tokens: 0, calls: [], chars: 0 }));
    e.tokens += cost;
    e.calls.push(t);
    e.chars += t.resultChars;
  }
  for (const [name, e] of byName) {
    if (e.tokens <= 0) continue;
    const share = Math.min(1, e.tokens / total);
    const biggest = [...e.calls].sort((x, y) => y.resultChars - x.resultChars).slice(0, 3);
    cands.push({
      share,
      tokens: e.tokens,
      finding: (severity) => ({
        kind: "expensive",
        severity,
        title: `Tool '${name}' results drove ~${pct(share)} of tokens`,
        detail:
          `${e.calls.length} call(s) returned ${fmt(e.chars)} chars. Each result stays in context and is re-sent on ` +
          `every later call (~${fmt(e.tokens)} tokens estimated). Largest: ` +
          biggest.map((t) => `"${t.inputSummary.slice(0, 60)}" (${fmt(t.resultChars)} chars)`).join("; ") + ".",
        suggestion: toolSuggestion(name),
        refs: biggest.map((t) => t.id),
      }),
    });
  }

  cands.sort((a, b) => b.tokens - a.tokens);
  const out: Finding[] = [];
  cands.forEach((c, i) => {
    const sev = sevForShare(c.share);
    if (sev) out.push(c.finding(sev));
    else if (i === 0) out.push(c.finding("info")); // always report the #1 consumer
  });
  return out;
}

function contextBloat(d: SessionDetail): Finding[] {
  const out: Finding[] = [];
  const main = callsByAgent(d.llm).get(null) ?? [];
  const toolById = new Map(d.tools.map((t) => [t.id, t]));

  const jumps: Finding[] = [];
  const jumpSizes: number[] = [];
  for (let i = 0; i + 1 < main.length; i++) {
    const jump = main[i + 1].contextTokens - main[i].contextTokens;
    if (jump <= THRESHOLDS.jumpWarn) continue;
    const ts = main[i].toolUseIds.map((id) => toolById.get(id)).filter((t): t is ToolCall => !!t);
    ts.sort((a, b) => b.resultChars - a.resultChars);
    const culprit = ts[0];
    const remaining = main.length - (i + 1);
    jumpSizes.push(jump);
    jumps.push({
      kind: "context-bloat",
      severity: jump > THRESHOLDS.jumpHigh ? "high" : "warn",
      title: culprit
        ? `${culprit.name} result added ${fmt(jump)} tokens of context in one step`
        : `Context grew by ${fmt(jump)} tokens in one step`,
      detail: culprit
        ? `"${culprit.inputSummary.slice(0, 100)}" returned ${fmt(culprit.resultChars)} chars. ` +
          `It was re-sent on up to ${remaining} later call(s) (~${fmt(jump * remaining)} tokens).`
        : `Between two main-thread calls the context jumped from ${fmt(main[i].contextTokens)} to ` +
          `${fmt(main[i + 1].contextTokens)} (large prompt, pasted file or attachment).`,
      suggestion: culprit
        ? toolSuggestion(culprit.name)
        : "Avoid pasting large files or logs; reference paths and let the agent read only the needed parts.",
      refs: [main[i + 1].id, ...(culprit ? [culprit.id] : [])],
    });
  }
  // keep the largest few jumps, summarize the rest
  const order = jumps.map((f, i) => ({ f, s: jumpSizes[i] })).sort((a, b) => b.s - a.s);
  out.push(...order.slice(0, THRESHOLDS.maxJumpFindings).map((x) => x.f));
  if (order.length > THRESHOLDS.maxJumpFindings) {
    const rest = order.slice(THRESHOLDS.maxJumpFindings);
    out.push({
      kind: "context-bloat",
      severity: "info",
      title: `${rest.length} more large context jumps (>${fmt(THRESHOLDS.jumpWarn)} each)`,
      detail: `Together they added ~${fmt(rest.reduce((s, x) => s + x.s, 0))} tokens of context.`,
      suggestion: "Look for repeated large reads/outputs and trim them at the source.",
      refs: rest.flatMap((x) => x.f.refs),
    });
  }

  const peak = main.reduce((m, c) => (c.contextTokens > m.contextTokens ? c : m), main[0] ?? null);
  const window = contextWindowOf(d);
  const lim = contextLimits(window);
  if (peak && peak.contextTokens > lim.warn) {
    out.push({
      kind: "context-bloat",
      severity: peak.contextTokens > lim.high ? "high" : "warn",
      title: `Main context reached ${fmt(peak.contextTokens)} tokens (${pct(peak.contextTokens / window)} of ${fmt(window)})`,
      detail:
        "Near the context limit every call is expensive, quality degrades and auto-compaction kicks in, " +
        "which loses detail.",
      suggestion:
        "Start a fresh session for new tasks, /compact proactively at a natural break, and push exploration into subagents.",
      refs: [peak.id],
    });
  }

  if (d.compactions.length > 0) {
    const pre = d.compactions.map((c) => c.preTokens).filter((x): x is number => x != null);
    out.push({
      kind: "context-bloat",
      severity: d.compactions.length >= 2 ? "warn" : "info",
      title: `Context was compacted ${d.compactions.length} time(s)`,
      detail:
        (pre.length ? `Context before compaction: ${pre.map(fmt).join(", ")} tokens. ` : "") +
        "Compaction summarizes earlier turns, so details from before it can be lost.",
      suggestion: "Split long work into separate sessions, and keep large tool outputs out of the main thread.",
      refs: d.compactions.map((c) => c.timestamp),
    });
  }
  return out;
}

function retryLoops(d: SessionDetail): Finding[] {
  const out: Finding[] = [];
  const byAgent = new Map<string | null, ToolCall[]>();
  for (const t of d.tools) {
    let arr = byAgent.get(t.agentId);
    if (!arr) byAgent.set(t.agentId, (arr = []));
    arr.push(t);
  }
  for (const [agentId, ts] of byAgent) {
    ts.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const where = agentLabel(d, agentId);

    // Identical calls (same tool + inputKey) clustered close together. A repeat only
    // joins a cluster if it is within REPEAT_WINDOW tool calls of the previous one and
    // no successful file edit happened in between (re-running tests after an edit is
    // normal). Observation-only actions (screenshots, waits) are ignored.
    const clusters = new Map<string, { items: ToolCall[]; lastIdx: number; lastMut: number }>();
    const done: ToolCall[][] = [];
    let mutations = 0;
    ts.forEach((t, idx) => {
      if (MUTATING_TOOLS.has(t.name) && !t.isError) mutations++;
      if (OBSERVATION_RE.test(t.inputSummary)) return;
      const k = t.name + "|" + t.inputKey;
      const c = clusters.get(k);
      if (c && idx - c.lastIdx <= THRESHOLDS.repeatWindow && c.lastMut === mutations) {
        c.items.push(t);
        c.lastIdx = idx;
      } else {
        if (c) done.push(c.items);
        clusters.set(k, { items: [t], lastIdx: idx, lastMut: mutations });
      }
    });
    for (const c of clusters.values()) done.push(c.items);
    // one finding per tool name per agent (worst cluster), mention the others
    const byTool = new Map<string, ToolCall[][]>();
    for (const g of done) {
      if (g.length < THRESHOLDS.repeatWarn) continue;
      let arr = byTool.get(g[0].name);
      if (!arr) byTool.set(g[0].name, (arr = []));
      arr.push(g);
    }
    for (const gs of byTool.values()) {
      gs.sort((a, b) => b.length - a.length);
      const g = gs[0];
      const others = gs.slice(1);
      const errors = g.filter((t) => t.isError).length;
      out.push({
        kind: "retry-loop",
        severity: g.length >= THRESHOLDS.repeatHigh ? "high" : "warn",
        title: `${g[0].name} called ${g.length}× in a row with identical input in ${where}`,
        detail:
          `"${g[0].inputSummary.slice(0, 100)}"` + (errors ? `, ${errors} of them failed` : "") +
          `. Repeating the same call with nothing changed in between usually means the agent is stuck ` +
          `or lost track of an earlier result (~${fmt(g.reduce((s, t) => s + t.attributedTokens, 0))} tokens attributed).` +
          (others.length ? ` ${others.length} other repeated ${g[0].name} input(s) were also seen.` : ""),
        suggestion: errors
          ? "Fix the underlying error (permissions, path, missing dependency) or tell the agent to stop and ask after a failure."
          : "Keep needed results in a note/file, or give clearer instructions so the agent doesn't re-run the same call.",
        refs: [...g, ...others.flat()].map((t) => t.id),
      });
    }

    // consecutive errors of the same tool (other tools in between don't break the run,
    // a success of the same tool does)
    let run: ToolCall[] = [];
    const flush = () => {
      if (run.length >= THRESHOLDS.errorRunWarn) {
        out.push({
          kind: "retry-loop",
          severity: run.length >= THRESHOLDS.errorRunHigh ? "high" : "warn",
          title: `${run.length} consecutive ${run[0].name} errors in ${where}`,
          detail: `The agent kept retrying a failing tool. Last input: "${run[run.length - 1].inputSummary.slice(0, 100)}".`,
          suggestion:
            "Check the error cause (permissions, wrong path, missing tool) and fix the environment or the instruction instead of letting it retry.",
          refs: run.map((t) => t.id),
        });
      }
      run = [];
    };
    const names = new Set(ts.map((t) => t.name));
    for (const name of names) {
      for (const t of ts) {
        if (t.name !== name) continue;
        if (t.isError) run.push(t);
        else flush();
      }
      flush();
    }
  }
  return out;
}

export function analyze(detail: SessionDetail): Finding[] {
  const all = [...expensive(detail), ...contextBloat(detail), ...retryLoops(detail)];
  return all
    .map((f, i) => ({ f, i }))
    .sort(
      (a, b) =>
        KIND_RANK[a.f.kind] - KIND_RANK[b.f.kind] || SEV_RANK[a.f.severity] - SEV_RANK[b.f.severity] || a.i - b.i,
    )
    .map((x) => x.f);
}
