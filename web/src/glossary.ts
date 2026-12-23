// Plain-language definitions shown by <Tip term="..."/>. Keep each to 1–3 short sentences.

export const GLOSSARY = {
  weighted: {
    term: "Weighted tokens",
    def: "Input + cache writes + output. Cache reads are left out because they cost about a tenth as much. The best single number for what a session really cost.",
  },
  total: {
    term: "Total tokens (incl. cache reads)",
    def: "Everything the model processed, including context re-read from cache on every call. Usually far larger than weighted tokens, and mostly cheap.",
  },
  cacheRead: {
    term: "Cache read",
    def: "Context the model re-read from the prompt cache instead of processing it fresh. Billed at roughly 10% of normal input.",
  },
  cacheWrite: {
    term: "Cache write",
    def: "New context stored in the prompt cache so later calls can reuse it. Costs a little more than normal input once; reading it back later is cheap.",
  },
  uncached: {
    term: "Uncached input",
    def: "Input processed fresh at full price, neither read from nor written to the cache. Usually tiny.",
  },
  cacheHit: {
    term: "Cache hit ratio",
    def: "Share of input that came from cache: cache reads ÷ (cache reads + cache writes + uncached input). Higher is better; 90%+ is normal for long sessions.",
  },
  coldRestart: {
    term: "Cold restart",
    def: "A prompt sent after a 5+ minute break. The cache had expired, so the whole conversation was written to cache again at full price.",
  },
  context: {
    term: "Context",
    def: "Everything sent to the model on one call: instructions, the conversation so far, file contents and tool results. It grows with every step until it is compacted.",
  },
  peakContext: {
    term: "Peak context",
    def: "The largest context in this session. Close to the 200k limit, Claude Code compacts (summarizes) the conversation and detail can be lost.",
  },
  compaction: {
    term: "Compaction",
    def: "Claude Code summarized the conversation to free space in the context. Shown as a marker on the context chart.",
  },
  attributed: {
    term: "Attributed tokens",
    def: "Estimated tokens a tool caused: its share of the output of the call that ran it, plus how much its result grew the next call's context. Good for ranking tools, not for billing.",
  },
  turn: {
    term: "Prompt (turn)",
    def: "One message you typed, plus everything the agent did until your next message: model calls, tools and subagents.",
  },
  perPrompt: {
    term: "Per prompt",
    def: "Weighted tokens divided by the number of prompts you typed. Shows how expensive a typical request is.",
  },
  correction: {
    term: "Correction",
    def: "A prompt that pushes back or redirects (\"no\", \"wrong file\", \"revert that\"). Detected from wording, so it is a rough signal. Often means the prompt before it was too vague.",
  },
  fileRefs: {
    term: "File refs",
    def: "The prompt names a specific path, @file or line number. Specific prompts usually need fewer exploratory tool calls.",
  },
  subagent: {
    term: "Subagent",
    def: "A separate agent (Explore, Plan, …) the main agent starts with the Agent tool. It has its own context and returns a summary, keeping exploration out of your main conversation.",
  },
  returned: {
    term: "Returned",
    def: "Characters the subagent sent back to the main conversation: what you actually got for its tokens.",
  },
  llmCall: {
    term: "LLM call",
    def: "One request to the model. A single prompt usually makes several: one per step between tool calls.",
  },
  toolCall: {
    term: "Tool call",
    def: "One action the agent took: read a file, run a command, search, edit, start a subagent.",
  },
  p90: {
    term: "p90 result",
    def: "90% of this tool's results were smaller than this. Big values mean a few calls dump a lot of text into the context.",
  },
  savings: {
    term: "Est. savings",
    def: "Rough weighted tokens per week you would save by making this change, based on your own sessions in this range. A guide for priority, not a promise.",
  },
  window5h: {
    term: "5-hour window",
    def: "Claude plans limit usage in rolling 5-hour windows that start with your first message. Covers all projects.",
  },
  weekly: {
    term: "Weekly limit",
    def: "Plans also cap usage per week. Covers all projects since the week started.",
  },
  planVsEstimate: {
    term: "Plan % vs estimate",
    def: "Plan % is the exact figure Claude Code receives from Anthropic, captured from its status line. The estimate counts weighted tokens in local logs against limits you set, because plans don't publish token numbers. Run `llm-dashboard setup-statusline` once to get exact plan %.",
  },
  reported: {
    term: "Reported by Claude Code",
    def: "Claude Code's own running cost record for this session. llm-dashboard counts tokens independently from the log; the two should match closely.",
  },
  live: {
    term: "Live",
    def: "The session's log changed in the last 2 minutes. State, timer and counters update as Claude Code writes new events.",
  },
} as const satisfies Record<string, { term: string; def: string }>;

export type Term = keyof typeof GLOSSARY;
