// Real user prompts -> Turn[] (one per prompt, everything until the next prompt).
// Pure heuristics; no LLM calls.
import type { LlmCall, Subagent, ToolCall, Turn } from "../shared/types.ts";

type Json = Record<string, any>;

export interface RawPrompt {
  timestamp: string;
  text: string;
}

// Wrapper blocks Claude Code adds around (or next to) the user's own words.
const WRAPPER_RE =
  /<(ide_[a-z_]+|system-reminder|local-command-[a-z-]+|command-[a-z-]+|user-prompt-submit-hook)\b[^>]*>[\s\S]*?<\/\1>/g;

/** The user's own words in a main-thread user line, or null if it isn't a real prompt. */
export function turnPromptText(line: Json): string | null {
  if (line.isMeta || line.isSidechain || line.isCompactSummary || line.isVisibleInTranscriptOnly) return null;
  const c = line.message?.content;
  let parts: string[] = [];
  if (typeof c === "string") parts = [c];
  else if (Array.isArray(c)) {
    if (c.some((b: Json) => b?.type === "tool_result")) return null;
    parts = c.filter((b: Json) => b?.type === "text" && typeof b.text === "string").map((b: Json) => b.text);
  }
  const text = parts
    .map((p) => p.replace(WRAPPER_RE, "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) return null;
  if (text.startsWith("[Request interrupted")) return null;
  // Other <...> wrappers are system/agent traffic (task notifications, relays, wake-ups,
  // command output). Pasted content is the user's own input.
  if (text.startsWith("<") && !text.startsWith("<pasted_content")) return null;
  return text;
}

const norm = (s: string) =>
  s.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/^[\s"'`*_>\-.,!:;(]+/, "");

const CORRECTION_START =
  /^(no\b|nope\b|nah\b|wrong\b|that'?s not\b|that is not\b|this is not\b|this isn'?t\b|not what\b|not quite\b|revert\b|undo\b|roll ?back\b|stop\b|instead\b|actually\b|why did you\b|why are you\b|why is it\b|you didn'?t\b|you did not\b|you forgot\b|you missed\b|you broke\b|still\b|it'?s still\b|it is still\b|doesn'?t work|does not work|didn'?t work|did not work|it doesn'?t\b|it does not\b|it didn'?t\b|not working\b|incorrect\b|that'?s wrong\b|this is wrong\b|same (error|issue|problem)\b|are you sure\b|even after\b|that didn'?t\b|that did not\b|this didn'?t\b|it'?s not\b|it is not\b)/;
const CORRECTION_ANYWHERE =
  /((does|did|is|was)(n'?t| not) work|not working|still (not|failing|broken|getting|the same|same|wrong|showing|happening)|that'?s not what|not what i (asked|wanted|meant|said)|you (broke|missed|forgot)|same (error|issue|problem) (again|still)|wrong (file|place|one|approach))/;

/** Heuristic: the prompt pushes back on / redirects the previous answer. */
export function isCorrectionPrompt(text: string): boolean {
  const t = norm(text);
  if (CORRECTION_START.test(t)) return true;
  return t.length < 160 && CORRECTION_ANYWHERE.test(t);
}

const CODE_EXT =
  "ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|rb|php|cs|cpp|cc|c|h|hpp|m|scala|dart|lua|md|mdx|json|jsonc|ya?ml|toml|ini|cfg|conf|sql|sh|bash|zsh|ps1|bat|css|scss|sass|less|html?|vue|svelte|astro|xml|gradle|tf|proto|graphql|txt|csv|env|lock|dockerfile";
const PATH_RE = /[\w.~-]*[\\/][\w.\\/-]*\.[a-z0-9]{1,10}\b/i;
const AT_RE = /(^|\s)@[\w-]+[\\/.][\w.\\/-]*/;
const FILE_LINE_RE = /\b[\w-]+\.[a-z0-9]{1,10}:\d+/i;
const BARE_FILE_RE = new RegExp(`\\b[\\w-]+\\.(${CODE_EXT})\\b`, "i");
const NOT_FILES_RE = /\b(node|next|vue|react|three|express|nuxt|d3|chart|socket\.io)\.js\b/gi;

/** Prompt names concrete files: paths, @mentions, file:line, or file names with a known extension. */
export function hasFileRefsPrompt(text: string): boolean {
  const t = text.replace(/https?:\/\/\S+/g, " ").replace(NOT_FILES_RE, " ");
  return PATH_RE.test(t) || AT_RE.test(t) || FILE_LINE_RE.test(t) || BARE_FILE_RE.test(t);
}

function preview(text: string): string {
  const one = text
    .replace(/<pasted_content[^>]*>/g, "[paste] ")
    .replace(/<\/pasted_content>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > 160 ? one.slice(0, 159) + "…" : one;
}

const maxStr = (a: string, b: string | null | undefined) => (b && b > a ? b : a);

/**
 * Build turns: every LLM call, tool call and subagent whose timestamp falls between
 * a prompt and the next prompt belongs to that prompt (subagents included).
 */
export function buildTurns(prompts: RawPrompt[], llm: LlmCall[], tools: ToolCall[], agents: Subagent[]): Turn[] {
  const ps = prompts.filter((p) => p.timestamp).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const turns: Turn[] = ps.map((p, index) => ({
    index,
    timestamp: p.timestamp,
    promptChars: p.text.length,
    promptPreview: preview(p.text),
    isCorrection: index > 0 && isCorrectionPrompt(p.text),
    hasFileRefs: hasFileRefsPrompt(p.text),
    llmCalls: 0,
    toolCalls: 0,
    subagents: 0,
    weightedTokens: 0,
    totalTokens: 0,
    contextStart: 0,
    contextEnd: 0,
    durationMs: 0,
    errors: 0,
  }));
  if (turns.length === 0) return turns;
  const lastEvent = turns.map((t) => t.timestamp);

  // index of the turn a timestamp belongs to (-1 = before the first prompt)
  const turnOf = (ts: string): number => {
    let lo = 0, hi = ps.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ps[mid].timestamp <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };

  for (const c of llm) {
    if (!c.timestamp) continue;
    const i = turnOf(c.timestamp);
    if (i < 0) continue;
    const t = turns[i];
    t.llmCalls++;
    t.weightedTokens += c.usage.input + c.usage.cacheCreation + c.usage.output;
    t.totalTokens += c.usage.input + c.usage.cacheCreation + c.usage.cacheRead + c.usage.output;
    if (c.agentId === null) {
      if (t.contextStart === 0) t.contextStart = c.contextTokens;
      t.contextEnd = c.contextTokens;
    }
    lastEvent[i] = maxStr(lastEvent[i], c.timestamp);
  }
  for (const tc of tools) {
    if (!tc.timestamp) continue;
    const i = turnOf(tc.timestamp);
    if (i < 0) continue;
    turns[i].toolCalls++;
    if (tc.isError) turns[i].errors++;
    lastEvent[i] = maxStr(lastEvent[i], tc.resultTimestamp);
  }
  for (const a of agents) {
    if (!a.startedAt) continue;
    const i = turnOf(a.startedAt);
    if (i < 0) continue;
    turns[i].subagents++;
    lastEvent[i] = maxStr(lastEvent[i], a.endedAt);
  }
  turns.forEach((t, i) => {
    // background work can outlive the turn; never run past the next prompt
    const end = i + 1 < turns.length && lastEvent[i] > turns[i + 1].timestamp ? turns[i + 1].timestamp : lastEvent[i];
    const d = Date.parse(end) - Date.parse(t.timestamp);
    t.durationMs = Number.isFinite(d) && d > 0 ? d : 0;
  });
  return turns;
}
