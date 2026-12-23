// "What is the agent doing right now?" for a live session, derived from the
// already-parsed tail of the main + subagent transcripts. Pure, no I/O.
import type { LiveActivity, LlmCall, Subagent, ToolCall, Turn } from "../shared/types.ts";

/** Last main-thread user/assistant line, tracked while streaming the main file. */
export interface MainEvent {
  kind: "user" | "tool_result" | "assistant" | "stop";
  ts: string;
  stopReason: string | null;  // assistant lines only
  inputTs: string | null;     // last user/tool_result line at or before this one
}

type Json = Record<string, any>;

const SPAWN_TOOLS = new Set(["Agent", "Task"]);

/** Classify a main-thread user line for activity tracking; null = doesn't change state. */
export function userEventKind(o: Json): MainEvent["kind"] | null {
  if (o.isMeta || o.isCompactSummary) return null;
  const c = o.message?.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: Json) => b?.type === "tool_result")) return "tool_result";
    text = c.filter((b: Json) => b?.type === "text" && typeof b.text === "string").map((b: Json) => b.text).join("\n");
  }
  text = text.trim();
  if (!text) return null;
  // Interrupts and finished local slash commands (/clear, /model...) don't start generation.
  if (text.startsWith("[Request interrupted") || /<local-command-(stdout|stderr)>/.test(text)) return "stop";
  return "user";
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export function computeActivity(
  llm: LlmCall[],          // sorted by timestamp
  tools: ToolCall[],       // sorted by timestamp
  agents: Subagent[],
  turns: Turn[],
  resolved: Set<string>,   // tool_use ids that have a result
  mainLast: MainEvent | null,
  fallbackTs: string,
): LiveActivity {
  const turn = turns.length ? turns[turns.length - 1] : null;
  const turnStart = turn?.timestamp ?? "";

  // Only tools emitted by the latest assistant message of their thread can still be
  // running; older unresolved ones were abandoned (interrupt, crash, resume).
  const latest = new Map<string | null, LlmCall>();
  for (const c of llm) latest.set(c.agentId, c);
  const stopTs = mainLast?.kind === "stop" ? mainLast.ts : null;
  const running = tools.filter(
    (t) =>
      !resolved.has(t.id) &&
      t.timestamp >= turnStart &&
      !(stopTs && t.timestamp <= stopTs) &&
      (latest.get(t.agentId)?.toolUseIds.includes(t.id) ?? false),
  );

  const base = {
    turnIndex: turn?.index ?? null,
    turnTokens: turn?.weightedTokens ?? 0,
    turnToolCalls: turn?.toolCalls ?? 0,
    runningTools: running.map((t) => ({
      id: t.id, name: t.name, inputSummary: t.inputSummary, since: t.timestamp, agentId: t.agentId,
    })),
  };

  // 1. A running spawn tool, or a (background) subagent with running tools.
  const spawn = running.find((t) => t.subagentId != null || SPAWN_TOOLS.has(t.name));
  const mainTool = running.find((t) => t.agentId === null && t !== spawn);
  const bgTool = !spawn && !mainTool ? running.find((t) => t.agentId !== null) : undefined;
  if (spawn || bgTool) {
    const agentId = spawn ? spawn.subagentId : bgTool!.agentId;
    const agent = agentId ? agents.find((a) => a.agentId === agentId) : undefined;
    let inner: ToolCall | undefined;
    for (const t of running) if (agentId && t.agentId === agentId && t !== spawn) inner = t; // latest inside it
    return {
      state: "subagent",
      label: agent && agent.agentType !== "unknown" ? agent.agentType : spawn?.name ?? "subagent",
      detail: inner
        ? clip(`${inner.name}: ${inner.inputSummary}`, 200)
        : spawn?.inputSummary || agent?.description || null,
      agentId: agentId ?? null,
      since: spawn?.timestamp ?? agent?.startedAt ?? bgTool!.timestamp,
      ...base,
    };
  }

  // 2. Ordinary tools running in the main thread (oldest = the one blocking).
  if (mainTool) {
    return {
      state: "tool", label: mainTool.name, detail: mainTool.inputSummary || null,
      agentId: null, since: mainTool.timestamp, ...base,
    };
  }

  // 3. Nothing running: go by the last main-thread event.
  const nothing = { label: null, detail: null, agentId: null };
  if (mainLast) {
    if (
      mainLast.kind === "user" ||
      mainLast.kind === "tool_result" ||
      (mainLast.kind === "assistant" && mainLast.stopReason === null) // still streaming
    )
      return { state: "thinking", ...nothing, since: mainLast.inputTs ?? mainLast.ts, ...base };
    if (mainLast.kind === "assistant" && mainLast.stopReason === "end_turn")
      return { state: "waiting-user", ...nothing, since: mainLast.ts, ...base };
  }
  return { state: "idle", ...nothing, since: mainLast?.ts ?? fallbackTs, ...base };
}
