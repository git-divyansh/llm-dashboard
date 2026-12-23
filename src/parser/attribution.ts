// Shared token-attribution math, used by the parser (ToolCall.attributedTokens)
// and by analysis (estimated "carried" cost of a tool result over later calls).
import type { LlmCall, ToolCall } from "../shared/types.ts";

export interface ToolAttribution {
  /** Share of the emitting call's output tokens (split evenly between its tools). */
  output: number;
  /** Share of the next call's context growth (split by resultChars). */
  growth: number;
  /** How many later calls in the same agent re-sent this growth as context
   *  (stops at the first call whose context shrank, i.e. a compaction/clear). */
  carriedCalls: number;
}

/** Group LLM calls by agent (null = main thread), each list sorted by timestamp. */
export function callsByAgent(llm: LlmCall[]): Map<string | null, LlmCall[]> {
  const m = new Map<string | null, LlmCall[]>();
  for (const c of llm) {
    let arr = m.get(c.agentId);
    if (!arr) m.set(c.agentId, (arr = []));
    arr.push(c);
  }
  for (const arr of m.values()) arr.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return m;
}

export function attributeTools(llm: LlmCall[], tools: ToolCall[]): Map<string, ToolAttribution> {
  const byId = new Map(tools.map((t) => [t.id, t]));
  const out = new Map<string, ToolAttribution>();
  for (const calls of callsByAgent(llm).values()) {
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const ts = call.toolUseIds.map((id) => byId.get(id)).filter((t): t is ToolCall => !!t);
      if (ts.length === 0) continue;
      const next = calls[i + 1];
      const growth = next ? Math.max(0, next.contextTokens - call.contextTokens) : 0;
      // carried: count later calls until context shrinks below the level right after growth
      let carried = 0;
      if (next && growth > 0) {
        let prev = next.contextTokens;
        for (let j = i + 1; j < calls.length; j++) {
          if (calls[j].contextTokens < prev * 0.7) break; // compaction / context cleared
          prev = calls[j].contextTokens;
          carried++;
        }
      }
      const totalChars = ts.reduce((s, t) => s + t.resultChars, 0);
      for (const t of ts) {
        const frac = totalChars > 0 ? t.resultChars / totalChars : 1 / ts.length;
        out.set(t.id, {
          output: call.usage.output / ts.length,
          growth: growth * frac,
          carriedCalls: carried,
        });
      }
    }
  }
  return out;
}
