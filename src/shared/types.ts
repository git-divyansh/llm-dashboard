// Shared contracts between parser, analysis, server and web UI.
// The web UI imports this file directly (type-only). Keep it dependency-free.

export interface TokenUsage {
  input: number;          // input_tokens
  cacheCreation: number;  // cache_creation_input_tokens
  cacheRead: number;      // cache_read_input_tokens
  output: number;         // output_tokens
}

/** One API call to the model (deduplicated by message.id). */
export interface LlmCall {
  id: string;             // message.id
  timestamp: string;      // ISO, first line seen for this message
  model: string;
  agentId: string | null; // null = main thread
  usage: TokenUsage;
  /** Total context sent = input + cacheCreation + cacheRead. */
  contextTokens: number;
  stopReason: string | null;
  toolUseIds: string[];   // tool_use blocks emitted by this call
}

export interface ToolCall {
  id: string;             // tool_use id
  name: string;           // e.g. "Bash", "Read", "Agent", "mcp__x__y"
  agentId: string | null;
  timestamp: string;
  inputSummary: string;   // short, <=200 chars (command, file_path, pattern...)
  inputKey: string;       // stable hash/string of full input, used for retry-loop detection
  resultTimestamp: string | null;
  durationMs: number | null;
  isError: boolean;
  resultChars: number;    // size of tool_result content (proxy for context it added)
  /** Tokens attributed: output tokens of the call that emitted it (split evenly
   *  between tools in that call) + input growth of the next call in same agent. */
  attributedTokens: number;
  subagentId: string | null; // set when this tool spawned a subagent
}

export interface Subagent {
  agentId: string;
  agentType: string;      // from meta.json agentType, else "unknown"
  description: string;
  model: string | null;
  parentToolUseId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  usage: TokenUsage;      // sum over its LlmCalls
  totalTokens: number;    // input+cacheCreation+cacheRead+output
  llmCalls: number;
  toolCalls: number;
}

export interface Compaction {
  timestamp: string;
  preTokens: number | null;
}

export type FindingKind = "expensive" | "context-bloat" | "retry-loop";

export interface Finding {
  kind: FindingKind;
  severity: "info" | "warn" | "high";
  title: string;          // one line, e.g. "Subagent 'Explore' used 41% of tokens"
  detail: string;         // why it matters
  suggestion: string;     // what to do about it
  refs: string[];         // tool ids / agent ids / llm call ids involved
}

export interface SessionSummary {
  sessionId: string;
  projectDir: string;     // folder name under ~/.claude/projects
  cwd: string | null;     // real working directory from the log
  title: string;          // first user prompt, truncated to 120 chars
  startedAt: string | null;
  endedAt: string | null; // last event timestamp
  models: string[];
  usage: TokenUsage;      // main + subagents
  totalTokens: number;
  llmCalls: number;
  toolCalls: number;
  subagents: number;
  peakContextTokens: number;
  isLive: boolean;        // file modified in last 2 minutes
  /** What the agent is doing right now; null when not live. */
  activity: LiveActivity | null;
  /** Claude Code's own accounting from the last `cost-state` line, for cross-checking. */
  reported: ReportedCost | null;
  version: string | null; // Claude Code version
}

export interface SessionDetail extends SessionSummary {
  llm: LlmCall[];         // sorted by timestamp
  tools: ToolCall[];      // sorted by timestamp
  agents: Subagent[];
  compactions: Compaction[];
  findings: Finding[];
  /** Per tool name rollup, sorted by attributedTokens desc. */
  toolStats: { name: string; calls: number; errors: number; attributedTokens: number; resultChars: number }[];
  /** One entry per real user prompt in the main thread. */
  turns: Turn[];
}

/** A user prompt and everything the agent did until the next prompt. */
export interface Turn {
  index: number;
  timestamp: string;
  promptChars: number;
  promptPreview: string;     // <=160 chars
  isCorrection: boolean;     // heuristic: user pushing back / redirecting ("no", "wrong", "instead", "revert", "that's not"...)
  hasFileRefs: boolean;      // prompt names paths/@files/line numbers (specific context)
  llmCalls: number;          // incl. subagents spawned in this turn
  toolCalls: number;
  subagents: number;
  weightedTokens: number;    // input + cacheCreation + output
  totalTokens: number;       // incl. cache reads
  contextStart: number;
  contextEnd: number;
  durationMs: number;
  errors: number;
}

// ---------- Cross-session analytics: GET /api/insights?project=&days= ----------

export interface Recommendation {
  id: string;                // stable rule id, e.g. "cache-cold-restarts"
  category: "prompting" | "subagents" | "tools" | "context" | "cache" | "models";
  impact: "high" | "medium" | "low";
  title: string;             // imperative, specific: "Start fresh sessions instead of resuming after breaks"
  evidence: string;          // numbers from the user's own data
  action: string;            // concrete next step
  estSavingsTokens: number | null; // weighted tokens/week, rough
  sessionIds: string[];      // examples
}

export interface Insights {
  scope: { project: string | null; days: number; sessions: number; from: string | null; to: string | null };
  totals: { totalTokens: number; weightedTokens: number; llmCalls: number; toolCalls: number; subagentRuns: number; prompts: number; activeHours: number };
  cache: {
    hitRatio: number;            // cacheRead / (cacheRead + cacheCreation + input)
    cacheReadTokens: number; cacheWriteTokens: number; uncachedInputTokens: number;
    coldRestarts: number;        // calls after a >5 min idle gap that re-wrote most of the context to cache
    coldRestartTokens: number;
  };
  daily: { date: string; weightedTokens: number; totalTokens: number; sessions: number; prompts: number; cacheHitRatio: number }[];
  hourOfWeek: { dow: number; hour: number; weightedTokens: number }[]; // local time
  models: { model: string; calls: number; weightedTokens: number; share: number; mainCalls: number; subagentCalls: number }[];
  tools: { name: string; calls: number; errorRate: number; attributedTokens: number; share: number; avgResultChars: number; p90ResultChars: number }[];
  subagents: { agentType: string; runs: number; totalTokens: number; avgTokens: number; avgToolCalls: number; avgDurationMs: number; returnedChars: number; models: string[] }[];
  prompts: {
    count: number; medianChars: number;
    correctionRate: number;      // share of prompts flagged isCorrection
    fileRefRate: number;
    buckets: { label: string; minChars: number; maxChars: number | null; prompts: number; avgWeightedTokens: number; avgToolCalls: number; correctionFollowRate: number }[];
    // correctionFollowRate: share of prompts in bucket whose NEXT prompt is a correction
  };
  sessions: { sessionId: string; projectDir: string; title: string; startedAt: string | null; durationMin: number; prompts: number; weightedTokens: number; totalTokens: number; peakContext: number; tokensPerPrompt: number; findings: number }[];
  recommendations: Recommendation[]; // sorted by impact then estSavingsTokens
}

export interface LimitsConfig {
  /** Tokens allowed per rolling session window (user-configured; Claude plan limits aren't in local logs). */
  sessionWindowTokens: number | null;
  sessionWindowHours: number;   // default 5
  weeklyTokens: number | null;
  weekStartsOn: number;         // 0=Sunday .. 6
}

export interface UsageStatus {
  config: LimitsConfig;
  windowUsed: number;           // tokens in current rolling window, all projects
  windowStartedAt: string | null;
  windowResetsAt: string | null;
  weekUsed: number;
  weekResetsAt: string;
  /** "weighted" tokens = input + cacheCreation + output (cache reads excluded, they're cheap). */
  countingRule: string;
  /** Exact plan usage captured from Claude Code's status line (`llm-dashboard statusline`); null if never captured. */
  plan: PlanLimits | null;
}

export interface PlanLimits {
  capturedAt: string;           // ISO, when Claude Code last reported it
  fiveHour: { usedPercentage: number; resetsAt: string } | null;
  sevenDay: { usedPercentage: number; resetsAt: string } | null;
  stale: boolean;               // resetsAt already passed or capturedAt older than 10 min
}

export interface LiveActivity {
  state: "thinking" | "tool" | "subagent" | "waiting-user" | "idle";
  /** e.g. tool name "Bash", or subagent type */
  label: string | null;
  /** e.g. the command or file path, <=200 chars */
  detail: string | null;
  agentId: string | null;
  since: string;                // ISO, when this state began
  turnIndex: number | null;
  turnTokens: number;           // weighted tokens so far in the current turn
  turnToolCalls: number;
  runningTools: { id: string; name: string; inputSummary: string; since: string; agentId: string | null }[];
}

export interface ReportedCost {
  totalCostUSD: number;
  byModel: { model: string; input: number; output: number; cacheRead: number; cacheCreation: number }[];
  /** cost-state covers one Claude Code process only (resume = new process): [startTime, line]. */
  windowStart: string | null;
  windowEnd: string | null;
  /** Our parsed weighted tokens (input + cacheCreation + output, main + subagents) inside that window. Cache reads are excluded: Claude Code's unlogged background calls re-read the cached context and inflate them. */
  parsedInWindow: number;
}

/** A logical project: one or more Claude Code project folders (renamed/moved folders are merged). */
export interface Project {
  /** Stable id: "git:<normalized remote>" | "alias:<name>" | "dir:<projectDir>". Use this in ?project= */
  id: string;
  name: string;                 // display name (repo or folder basename)
  /** Primary folder (most recent) and all merged folders. */
  projectDir: string;
  projectDirs: string[];
  cwd: string | null;
  cwds: string[];
  mergedBy: "git-remote" | "git-root-commit" | "manual" | "single";
  sessions: number;
  lastActivity: string | null;
  isLive: boolean;
}

/** Saved in ~/.llm-dashboard/projects.json. PUT /api/projects/merge {into: projectId, dirs: string[]}; DELETE /api/projects/merge/:projectDir */
export interface ProjectIdentityStore {
  /** projectDir -> identity key, remembered while the folder still existed (survives later renames). */
  identities: Record<string, { key: string; source: "git-remote" | "git-root-commit"; cwd: string; seenAt: string }>;
  /** Manual merges: projectDir -> target project id. Overrides automatic grouping. */
  manual: Record<string, string>;
  /** Pairs the user dismissed as "not the same project" (sorted "a|b" project ids). */
  dismissed: string[];
}

/** Returned by GET /api/projects/suggestions: folders that look like the same project after a rename. */
export interface MergeSuggestion {
  projectIds: string[];         // 2+ project ids
  reason: string;               // e.g. "same folder name 'Youtube-uploader'; old path no longer exists"
  confidence: "high" | "medium";
}

/** Server-Sent Events on GET /api/events */
export type LiveEvent =
  | { type: "session-updated"; sessionId: string; projectDir: string }
  | { type: "session-added"; sessionId: string; projectDir: string }
  | { type: "hello"; defaultProject: string | null };
