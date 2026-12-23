// Claude Code transcript (JSONL) -> SessionDetail.
// Pure: reads files, no watching. Unknown line types are ignored and
// malformed lines (e.g. a partially written last line) are skipped.
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type {
  Compaction,
  LlmCall,
  ReportedCost,
  SessionDetail,
  SessionSummary,
  Subagent,
  TokenUsage,
  ToolCall,
} from "../shared/types.ts";
import { analyze } from "../analysis/index.ts";
import { attributeTools } from "./attribution.ts";
import { buildTurns, turnPromptText, type RawPrompt } from "./turns.ts";
import { computeActivity, userEventKind, type MainEvent } from "./activity.ts";

const LIVE_WINDOW_MS = 2 * 60 * 1000;
const SPAWN_TOOLS = new Set(["Agent", "Task"]);

type Json = Record<string, any>;

/**
 * Stream a JSONL file and call onLine for every parsed object.
 * Splits on "\n" only: node:readline also splits on U+2028/U+2029, which
 * appear unescaped inside JSON strings in real transcripts.
 */
export async function readJsonl(file: string, onLine: (o: Json) => void): Promise<void> {
  const stream = createReadStream(file, { encoding: "utf8" });
  let rest = "";
  const handle = (line: string) => {
    const s = line.trim();
    if (!s) return;
    let o: unknown;
    try {
      o = JSON.parse(s);
    } catch {
      return; // malformed / partially written line
    }
    if (o && typeof o === "object" && !Array.isArray(o)) onLine(o as Json);
  };
  for await (const chunk of stream as AsyncIterable<string>) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const p of parts) handle(p);
  }
  handle(rest);
}

function emptyUsage(): TokenUsage {
  return { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 };
}
function addUsage(a: TokenUsage, b: TokenUsage): void {
  a.input += b.input;
  a.cacheCreation += b.cacheCreation;
  a.cacheRead += b.cacheRead;
  a.output += b.output;
}
function totalOf(u: TokenUsage): number {
  return u.input + u.cacheCreation + u.cacheRead + u.output;
}
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const keys = Object.keys(v as Json).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((v as Json)[k])).join(",") + "}";
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

const SUMMARY_FIELDS = [
  "command", "file_path", "notebook_path", "pattern", "url", "query",
  "skill", "description", "prompt", "path", "subject", "taskId",
];

export function summarizeInput(name: string, input: unknown): string {
  if (input == null || typeof input !== "object") return truncate(String(input ?? ""), 200);
  const o = input as Json;
  let s = "";
  for (const f of SUMMARY_FIELDS) {
    if (typeof o[f] === "string" && o[f]) {
      s = o[f];
      if (f === "pattern" && typeof o.path === "string") s += `  in ${o.path}`;
      if (f === "file_path" && (o.offset != null || o.limit != null))
        s += ` [offset=${o.offset ?? 0}, limit=${o.limit ?? "-"}]`;
      break;
    }
  }
  if (!s) s = stableStringify(o);
  void name;
  return truncate(s, 200);
}

function inputKeyOf(name: string, input: unknown): string {
  return name + ":" + createHash("sha1").update(stableStringify(input)).digest("hex").slice(0, 16);
}

function resultLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const b of content) {
      if (typeof b === "string") n += b.length;
      else if (b && typeof b === "object") {
        if (typeof b.text === "string") n += b.text.length;
        else if (b.type === "image") n += 0; // images cost tokens but have no char size
        else n += stableStringify(b).length;
      }
    }
    return n;
  }
  if (content && typeof content === "object") return stableStringify(content).length;
  return 0;
}

/** First real user prompt text, or null if this message isn't one. */
function promptText(line: Json): string | null {
  if (line.isMeta || line.isSidechain || line.isCompactSummary) return null;
  const c = line.message?.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: Json) => b?.type === "tool_result")) return null;
    text = c.filter((b: Json) => b?.type === "text" && typeof b.text === "string").map((b: Json) => b.text).join("\n");
  }
  text = text.trim();
  if (!text || text.startsWith("<")) return null;
  return text;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

interface MsgAcc {
  call: LlmCall;
  lastTs: string;
}

interface FileState {
  agentIdDefault: string | null;
  firstTs: string | null;
  lastTs: string | null;
  toolCount: number;
}

interface Ctx {
  msgs: Map<string, MsgAcc>;
  tools: Map<string, ToolCall>;
  toolAgentOfResult: Map<string, string>; // tool_use_id -> agentId from toolUseResult
  compactions: Compaction[];
  cwd: string | null;
  version: string | null;
  title: string | null;
  aiTitle: string | null;
  fallbackTitle: string | null; // tag-stripped first user message (e.g. <wake>/<relay> wrappers)
  prompts: RawPrompt[];         // real user prompts in the main thread
  promptUuids: Set<string>;
  resolved: Set<string>;         // tool_use ids that got a result
  mainLast: MainEvent | null;    // last main-thread user/assistant line (live activity)
  reported: ReportedCost | null; // last cost-state line
}

function minTs(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}
function maxTs(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function handleLine(o: Json, ctx: Ctx, fs: FileState, isMain: boolean): void {
  const ts: string | null = typeof o.timestamp === "string" ? o.timestamp : null;
  if (ts) {
    fs.firstTs = minTs(fs.firstTs, ts);
    fs.lastTs = maxTs(fs.lastTs, ts);
  }
  if (isMain) {
    if (!ctx.cwd && typeof o.cwd === "string") ctx.cwd = o.cwd;
    if (!ctx.version && typeof o.version === "string" && o.type !== "api-request") ctx.version = o.version;
  }
  const agentId: string | null =
    (typeof o.agentId === "string" && o.isSidechain !== false ? o.agentId : null) ?? fs.agentIdDefault;

  // Compactions (detected defensively across known shapes).
  if (
    (o.type === "system" && (/compact/i.test(String(o.subtype ?? "")) || o.compactMetadata)) ||
    (o.compactMetadata && o.type !== "user")
  ) {
    const pre = o.compactMetadata?.preTokens ?? o.compactMetadata?.pre_tokens ?? null;
    ctx.compactions.push({ timestamp: ts ?? "", preTokens: typeof pre === "number" ? pre : null });
    return;
  }

  if (isMain && agentId === null && ts && (o.type === "user" || o.type === "assistant")) {
    const last = ctx.mainLast;
    const prevInput = last ? (last.kind === "assistant" ? last.inputTs : last.ts) : null;
    if (o.type === "assistant") {
      if (o.message && typeof o.message === "object") {
        const sr = o.message.stop_reason;
        ctx.mainLast = { kind: "assistant", ts, stopReason: sr ? String(sr) : null, inputTs: prevInput };
      }
    } else {
      const kind = userEventKind(o);
      if (kind) ctx.mainLast = { kind, ts, stopReason: null, inputTs: ts };
    }
  }

  switch (o.type) {
    case "cost-state":
      if (isMain) {
        const r = parseReported(o);
        if (r) {
          r.windowStart = typeof o.startTime === "number" ? new Date(o.startTime).toISOString() : null;
          r.windowEnd = ts ?? fs.lastTs;
          ctx.reported = r;
        }
      }
      return;
    case "ai-title":
      if (isMain && typeof o.aiTitle === "string") ctx.aiTitle = o.aiTitle;
      return;
    case "summary":
      if (isMain && !ctx.aiTitle && typeof o.summary === "string") ctx.aiTitle = o.summary;
      return;
    case "assistant":
      return handleAssistant(o, ctx, fs, agentId, ts);
    case "user":
      return handleUser(o, ctx, agentId, ts, isMain);
    default:
      return; // unknown/irrelevant types ignored
  }
}

function handleAssistant(o: Json, ctx: Ctx, fs: FileState, agentId: string | null, ts: string | null): void {
  const m = o.message;
  if (!m || typeof m !== "object") return;
  const id: string = typeof m.id === "string" ? m.id : typeof o.uuid === "string" ? "uuid:" + o.uuid : "";
  if (!id) return;
  const t = ts ?? "";
  let acc = ctx.msgs.get(id);
  if (!acc) {
    const u = m.usage ?? {};
    const usage: TokenUsage = {
      input: num(u.input_tokens),
      cacheCreation: num(u.cache_creation_input_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      output: num(u.output_tokens),
    };
    acc = {
      call: {
        id,
        timestamp: t,
        model: typeof m.model === "string" ? m.model : "unknown",
        agentId,
        usage,
        contextTokens: usage.input + usage.cacheCreation + usage.cacheRead,
        stopReason: null,
        toolUseIds: [],
      },
      lastTs: t,
    };
    ctx.msgs.set(id, acc);
  } else {
    // Same message split over several lines: usage repeats; keep the largest output seen.
    const u = m.usage ?? {};
    if (num(u.output_tokens) > acc.call.usage.output) acc.call.usage.output = num(u.output_tokens);
    if (t && t < acc.call.timestamp) acc.call.timestamp = t;
  }
  if (m.stop_reason) acc.call.stopReason = String(m.stop_reason);
  const content = Array.isArray(m.content) ? m.content : [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if ((b.type === "tool_use" || b.type === "server_tool_use") && typeof b.id === "string") {
      if (!acc.call.toolUseIds.includes(b.id)) acc.call.toolUseIds.push(b.id);
      if (!ctx.tools.has(b.id)) {
        const name = typeof b.name === "string" ? b.name : "unknown";
        ctx.tools.set(b.id, {
          id: b.id,
          name,
          agentId,
          timestamp: t,
          inputSummary: summarizeInput(name, b.input),
          inputKey: inputKeyOf(name, b.input),
          resultTimestamp: null,
          durationMs: null,
          isError: false,
          resultChars: 0,
          attributedTokens: 0,
          subagentId: null,
        });
        fs.toolCount++;
      }
    } else if (typeof b.type === "string" && b.type.endsWith("_tool_result") && typeof b.tool_use_id === "string") {
      // server-side tool results arrive inside the assistant message
      applyResult(ctx, b.tool_use_id, b.content, !!b.is_error, t);
    }
  }
}

function applyResult(ctx: Ctx, toolUseId: string, content: unknown, isError: boolean, ts: string): void {
  ctx.resolved.add(toolUseId);
  const tool = ctx.tools.get(toolUseId);
  if (!tool) return;
  tool.resultChars += resultLength(content);
  tool.isError = tool.isError || isError;
  if (!tool.resultTimestamp && ts) {
    tool.resultTimestamp = ts;
    const d = Date.parse(ts) - Date.parse(tool.timestamp);
    tool.durationMs = Number.isFinite(d) && d >= 0 ? d : null;
  }
}

function handleUser(o: Json, ctx: Ctx, agentId: string | null, ts: string | null, isMain: boolean): void {
  const c = o.message?.content;
  if (Array.isArray(c)) {
    for (const b of c) {
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
        applyResult(ctx, b.tool_use_id, b.content, b.is_error === true, ts ?? "");
        const tur = o.toolUseResult;
        if (tur && typeof tur === "object" && typeof tur.agentId === "string")
          ctx.toolAgentOfResult.set(b.tool_use_id, tur.agentId);
      }
    }
  }
  if (isMain && agentId === null && ts) {
    const uuid = typeof o.uuid === "string" ? o.uuid : null;
    if (!uuid || !ctx.promptUuids.has(uuid)) {
      const text = turnPromptText(o);
      if (text) {
        ctx.prompts.push({ timestamp: ts, text });
        if (uuid) ctx.promptUuids.add(uuid);
      }
    }
  }
  if (isMain && agentId === null && !ctx.title) {
    const p = promptText(o);
    if (p) ctx.title = p;
    else if (!ctx.fallbackTitle && !o.isMeta && typeof c === "string") {
      const stripped = decodeEntities(c.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
      if (stripped) ctx.fallbackTitle = stripped;
    }
  }
}

/** Claude Code's own running totals (a `cost-state` line); null if it has neither field. */
function parseReported(o: Json): ReportedCost | null {
  const mu = o.modelUsage && typeof o.modelUsage === "object" && !Array.isArray(o.modelUsage) ? (o.modelUsage as Json) : null;
  if (typeof o.totalCostUSD !== "number" && !mu) return null;
  const byModel: ReportedCost["byModel"] = [];
  for (const [model, v] of Object.entries(mu ?? {})) {
    if (!v || typeof v !== "object") continue;
    byModel.push({
      model,
      input: num(v.inputTokens),
      output: num(v.outputTokens),
      cacheRead: num(v.cacheReadInputTokens),
      cacheCreation: num(v.cacheCreationInputTokens),
    });
  }
  return { totalCostUSD: num(o.totalCostUSD), byModel, windowStart: null, windowEnd: null, parsedInWindow: 0 };
}

async function safeStat(f: string) {
  try {
    return await stat(f);
  } catch {
    return null;
  }
}

async function readMeta(file: string): Promise<Json | null> {
  try {
    const o = JSON.parse(await readFile(file, "utf8"));
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

export async function parseSession(mainFile: string, projectDir: string): Promise<SessionDetail> {
  const sessionId = path.basename(mainFile, ".jsonl");
  const ctx: Ctx = {
    msgs: new Map(),
    tools: new Map(),
    toolAgentOfResult: new Map(),
    compactions: [],
    cwd: null,
    version: null,
    title: null,
    aiTitle: null,
    fallbackTitle: null,
    prompts: [],
    promptUuids: new Set(),
    resolved: new Set(),
    mainLast: null,
    reported: null,
  };
  const now = Date.now();
  let latestMtime = 0;

  const mainState: FileState = { agentIdDefault: null, firstTs: null, lastTs: null, toolCount: 0 };
  const mainStat = await safeStat(mainFile);
  if (mainStat) latestMtime = mainStat.mtimeMs;
  if (mainStat) await readJsonl(mainFile, (o) => handleLine(o, ctx, mainState, true));

  // Subagents: <dir>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json)
  const subDir = path.join(path.dirname(mainFile), sessionId, "subagents");
  const agents: Subagent[] = [];
  const agentStates = new Map<string, FileState>();
  let entries: string[] = [];
  try {
    entries = await readdir(subDir);
  } catch {
    /* no subagents */
  }
  const agentFiles = entries.filter((e) => /^agent-.+\.jsonl$/.test(e)).sort();
  for (const f of agentFiles) {
    const agentId = f.slice("agent-".length, -".jsonl".length);
    const full = path.join(subDir, f);
    const st = await safeStat(full);
    if (st && st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
    const meta = await readMeta(path.join(subDir, `agent-${agentId}.meta.json`));
    const state: FileState = { agentIdDefault: agentId, firstTs: null, lastTs: null, toolCount: 0 };
    agentStates.set(agentId, state);
    // Lines in a subagent file always belong to that agent.
    await readJsonl(full, (o) => handleLine({ ...o, agentId, isSidechain: true }, ctx, state, false));
    agents.push({
      agentId,
      agentType: typeof meta?.agentType === "string" ? meta.agentType : "unknown",
      description: typeof meta?.description === "string" ? meta.description : "",
      model: typeof meta?.model === "string" ? meta.model : null,
      parentToolUseId: typeof meta?.toolUseId === "string" ? meta.toolUseId : null,
      startedAt: state.firstTs,
      endedAt: state.lastTs,
      usage: emptyUsage(),
      totalTokens: 0,
      llmCalls: 0,
      toolCalls: 0,
    });
  }

  // "<synthetic>" entries are client-side placeholders (API errors, "No response requested."), not API calls.
  const llm = [...ctx.msgs.values()].map((a) => a.call).filter((c) => c.model !== "<synthetic>");
  llm.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const tools = [...ctx.tools.values()];
  tools.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Agents seen in main-file sidechain lines without their own file (older formats).
  const agentById = new Map(agents.map((a) => [a.agentId, a]));
  for (const c of llm) {
    if (c.agentId && !agentById.has(c.agentId)) {
      const a: Subagent = {
        agentId: c.agentId, agentType: "unknown", description: "", model: null, parentToolUseId: null,
        startedAt: null, endedAt: null, usage: emptyUsage(), totalTokens: 0, llmCalls: 0, toolCalls: 0,
      };
      agents.push(a);
      agentById.set(c.agentId, a);
    }
  }

  // Per-agent rollups.
  const modelCount = new Map<string, Map<string, number>>();
  for (const c of llm) {
    if (!c.agentId) continue;
    const a = agentById.get(c.agentId)!;
    addUsage(a.usage, c.usage);
    a.llmCalls++;
    a.startedAt = minTs(a.startedAt, c.timestamp || null);
    a.endedAt = maxTs(a.endedAt, c.timestamp || null);
    let mc = modelCount.get(a.agentId);
    if (!mc) modelCount.set(a.agentId, (mc = new Map()));
    mc.set(c.model, (mc.get(c.model) ?? 0) + 1);
  }
  for (const t of tools) if (t.agentId) {
    const a = agentById.get(t.agentId);
    if (a) a.toolCalls++;
  }
  for (const a of agents) {
    a.totalTokens = totalOf(a.usage);
    if (!a.model) {
      const mc = modelCount.get(a.agentId);
      if (mc) a.model = [...mc.entries()].filter(([m]) => m !== "<synthetic>").sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
    }
  }

  // Link spawning tool calls to subagents.
  const agentByParentTool = new Map<string, string>();
  for (const a of agents) if (a.parentToolUseId) agentByParentTool.set(a.parentToolUseId, a.agentId);
  for (const t of tools) {
    const viaMeta = agentByParentTool.get(t.id);
    const viaResult = ctx.toolAgentOfResult.get(t.id);
    const linked = viaMeta ?? (viaResult && agentById.has(viaResult) ? viaResult : null);
    if (linked) t.subagentId = linked;
    else if (SPAWN_TOOLS.has(t.name) && viaResult) t.subagentId = viaResult;
    if (t.subagentId) {
      const a = agentById.get(t.subagentId);
      if (a && !a.parentToolUseId) a.parentToolUseId = t.id;
    }
  }

  // Token attribution.
  const attr = attributeTools(llm, tools);
  for (const t of tools) {
    const a = attr.get(t.id);
    t.attributedTokens = a ? Math.round(a.output + a.growth) : 0;
  }

  // Tool stats.
  const statMap = new Map<string, SessionDetail["toolStats"][number]>();
  for (const t of tools) {
    let s = statMap.get(t.name);
    if (!s) statMap.set(t.name, (s = { name: t.name, calls: 0, errors: 0, attributedTokens: 0, resultChars: 0 }));
    s.calls++;
    if (t.isError) s.errors++;
    s.attributedTokens += t.attributedTokens;
    s.resultChars += t.resultChars;
  }
  const toolStats = [...statMap.values()].sort((a, b) => b.attributedTokens - a.attributedTokens || b.calls - a.calls);

  const usage = emptyUsage();
  for (const c of llm) addUsage(usage, c.usage);
  const models = [...new Set(llm.map((c) => c.model))].filter((m) => m && m !== "<synthetic>" && m !== "unknown");

  let startedAt = mainState.firstTs;
  let endedAt = mainState.lastTs;
  for (const s of agentStates.values()) {
    startedAt = minTs(startedAt, s.firstTs);
    endedAt = maxTs(endedAt, s.lastTs);
  }
  const mainCalls = llm.filter((c) => c.agentId === null);
  const peakContextTokens = (mainCalls.length ? mainCalls : llm).reduce((m, c) => Math.max(m, c.contextTokens), 0);

  ctx.compactions.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const isLive = latestMtime > 0 && now - latestMtime < LIVE_WINDOW_MS;
  const turns = buildTurns(ctx.prompts, llm, tools, agents);
  const activity = isLive
    ? computeActivity(llm, tools, agents, turns, ctx.resolved, ctx.mainLast, endedAt ?? new Date(now).toISOString())
    : null;

  const detail: SessionDetail = {
    sessionId,
    projectDir,
    cwd: ctx.cwd,
    title: truncate(ctx.title ?? ctx.aiTitle ?? ctx.fallbackTitle ?? "(untitled session)", 120),
    startedAt,
    endedAt,
    models,
    usage,
    totalTokens: totalOf(usage),
    llmCalls: llm.length,
    toolCalls: tools.length,
    subagents: agents.length,
    peakContextTokens,
    isLive,
    activity,
    reported: ctx.reported && {
      ...ctx.reported,
      parsedInWindow: llm
        .filter((c) => (!ctx.reported!.windowStart || c.timestamp >= ctx.reported!.windowStart) && (!ctx.reported!.windowEnd || c.timestamp <= ctx.reported!.windowEnd))
        .reduce((s, c) => s + c.usage.input + c.usage.cacheCreation + c.usage.output, 0),
    },
    version: ctx.version,
    llm,
    tools,
    agents: agents.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "")),
    compactions: ctx.compactions,
    findings: [],
    toolStats,
    turns,
  };
  detail.findings = analyze(detail);
  return detail;
}

export function summarize(d: SessionDetail): SessionSummary {
  return {
    sessionId: d.sessionId,
    projectDir: d.projectDir,
    cwd: d.cwd,
    title: d.title,
    startedAt: d.startedAt,
    endedAt: d.endedAt,
    models: d.models,
    usage: d.usage,
    totalTokens: d.totalTokens,
    llmCalls: d.llmCalls,
    toolCalls: d.toolCalls,
    subagents: d.subagents,
    peakContextTokens: d.peakContextTokens,
    isLive: d.isLive,
    activity: d.activity,
    reported: d.reported,
    version: d.version,
  };
}

/**
 * All main session files under projectsRoot (<projectsRoot>/<projectDir>/<sessionId>.jsonl),
 * newest first. mtimeMs is the latest mtime of the main file and its subagent files,
 * so it changes whenever any part of the session changes.
 */
export async function listSessionFiles(
  projectsRoot: string,
): Promise<{ projectDir: string; sessionId: string; file: string; mtimeMs: number }[]> {
  const out: { projectDir: string; sessionId: string; file: string; mtimeMs: number }[] = [];
  let dirs: import("node:fs").Dirent[] = [];
  try {
    dirs = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projectsRoot, d.name);
    let files: import("node:fs").Dirent[] = [];
    try {
      files = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const file = path.join(dir, f.name);
      const sessionId = f.name.slice(0, -".jsonl".length);
      const st = await safeStat(file);
      if (!st) continue;
      let mtimeMs = st.mtimeMs;
      const subDir = path.join(dir, sessionId, "subagents");
      try {
        for (const s of await readdir(subDir)) {
          if (!s.endsWith(".jsonl")) continue;
          const ss = await safeStat(path.join(subDir, s));
          if (ss && ss.mtimeMs > mtimeMs) mtimeMs = ss.mtimeMs;
        }
      } catch {
        /* none */
      }
      out.push({ projectDir: d.name, sessionId, file, mtimeMs });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}
