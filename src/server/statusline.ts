// `llm-dashboard statusline`: a Claude Code status line command that records exact plan usage.
// Claude Code pipes session JSON (incl. rate_limits.five_hour / seven_day) to it on every update;
// we save the latest snapshot to <configDir>/statusline.json and print one short line.
// Hot path: sync fs only, no heavy imports, never throws, prints at most what the chained command prints.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATUSLINE_FILE } from "./limits.ts";
import { defaultConfigDir } from "./paths.ts";

type Window = { usedPercentage: number; resetsAt: string };

export interface StatuslineSnapshot {
  v: 1;
  /** Last time Claude Code ran the status line. */
  updatedAt: string;
  /** Last time the input carried rate_limits (account-wide, so any session may refresh it). */
  planCapturedAt: string | null;
  fiveHour: Window | null;
  sevenDay: Window | null;
  session: { id: string | null; cwd: string | null; model: string | null; contextUsedPercentage: number | null };
}

const MAX_STDIN = 1 << 20;
const CHAIN_TIMEOUT_MS = 5000;

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const pctOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Claude Code's {used_percentage, resets_at (unix s)} -> ours. */
function windowFromInput(v: unknown): Window | null {
  const w = obj(v);
  const pct = pctOf(w?.used_percentage);
  const at = w?.resets_at;
  if (pct === null || typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  return { usedPercentage: pct, resetsAt: new Date(at * 1000).toISOString() };
}

function windowFromSaved(v: unknown): Window | null {
  const w = obj(v);
  const pct = pctOf(w?.usedPercentage);
  const at = typeof w?.resetsAt === "string" ? Date.parse(w.resetsAt) : NaN;
  return pct === null || !Number.isFinite(at) ? null : { usedPercentage: pct, resetsAt: new Date(at).toISOString() };
}

/** Merge Claude Code's stdin JSON into the previous snapshot. Input without rate_limits keeps the old plan data. */
export function buildSnapshot(input: unknown, prev: unknown, now: Date = new Date()): StatuslineSnapshot {
  const i = obj(input) ?? {};
  const p = obj(prev) ?? {};
  const rl = obj(i.rate_limits);
  const fiveHour = windowFromInput(rl?.five_hour);
  const sevenDay = windowFromInput(rl?.seven_day);
  const fresh = !!(fiveHour || sevenDay);
  const prevCaptured = typeof p.planCapturedAt === "string" && Number.isFinite(Date.parse(p.planCapturedAt)) ? p.planCapturedAt : null;
  const ctx = obj(i.context_window);
  const ws = obj(i.workspace);
  return {
    v: 1,
    updatedAt: now.toISOString(),
    planCapturedAt: fresh ? now.toISOString() : prevCaptured,
    fiveHour: fresh ? fiveHour : prevCaptured ? windowFromSaved(p.fiveHour) : null,
    sevenDay: fresh ? sevenDay : prevCaptured ? windowFromSaved(p.sevenDay) : null,
    session: {
      id: str(i.session_id),
      cwd: str(ws?.current_dir) ?? str(i.cwd),
      model: str(obj(i.model)?.display_name) ?? str(obj(i.model)?.id),
      contextUsedPercentage: pctOf(ctx?.used_percentage),
    },
  };
}

function untilText(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, "0")}m` : `${Math.round(h / 24)}d`;
}

/** One short line, e.g. "5h 42% (2h10m) · 7d 18% · ctx 63%". Windows whose reset time passed are left out. */
export function formatLine(s: StatuslineSnapshot, now: Date = new Date()): string {
  const t = now.getTime();
  const parts: string[] = [];
  const live = (w: Window | null) => (w && Date.parse(w.resetsAt) > t ? w : null);
  const fh = live(s.fiveHour);
  const sd = live(s.sevenDay);
  if (fh) parts.push(`5h ${Math.round(fh.usedPercentage)}% (${untilText(Date.parse(fh.resetsAt) - t)})`);
  if (sd) parts.push(`7d ${Math.round(sd.usedPercentage)}%`);
  if (s.session.contextUsedPercentage !== null) parts.push(`ctx ${Math.round(s.session.contextUsedPercentage)}%`);
  return parts.length ? parts.join(" · ") : "llm-dashboard";
}

function readJsonFile(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

/** Write via temp file + rename so the viewer never reads a half-written file. */
export function writeAtomic(file: string, data: string): boolean {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, data, "utf8");
    for (let attempt = 0; attempt < 3; attempt++) {
      try { renameSync(tmp, file); return true; } catch { /* Windows: target briefly locked, retry */ }
    }
  } catch { /* fall through */ }
  try { unlinkSync(tmp); } catch { /* already gone */ }
  return false;
}

/** Git Bash, like Claude Code uses on Windows; null elsewhere or if not found. */
function windowsBash(env: NodeJS.ProcessEnv): string | null {
  const candidates = [env.CLAUDE_CODE_GIT_BASH_PATH, "C:/Program Files/Git/bin/bash.exe", "C:/Program Files (x86)/Git/bin/bash.exe"];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

/** Run the user's previous status line command with the same stdin; its stdout, or null on failure/empty. */
function runChain(cmd: string, input: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const childEnv = { ...env, LLM_DASHBOARD_CHAINED: "1" };
    const opts = { input, encoding: "utf8" as const, timeout: CHAIN_TIMEOUT_MS, windowsHide: true, env: childEnv, maxBuffer: MAX_STDIN };
    const shell = env.LLM_DASHBOARD_CHAIN_SHELL || (process.platform === "win32" ? windowsBash(env) : null);
    const r = shell ? spawnSync(shell, ["-c", cmd], opts) : spawnSync(cmd, { ...opts, shell: true });
    if (r.error || r.status !== 0 || typeof r.stdout !== "string") return null;
    const out = r.stdout.replace(/\r?\n$/, "");
    return out.trim() ? out : null;
  } catch {
    return null;
  }
}

export interface StatuslineOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

/** Everything but the stdio: save the snapshot, return what to print. Never throws. */
export function handleStatusline(raw: string, opts: StatuslineOptions = {}): string {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  let line = "llm-dashboard";
  try {
    let input: unknown = null;
    try { input = JSON.parse(raw); } catch { /* not JSON: still print something */ }
    const dir = opts.configDir ?? defaultConfigDir();
    const file = join(dir, STATUSLINE_FILE);
    const snap = buildSnapshot(input, readJsonFile(file), now);
    if (input !== null) {
      try { mkdirSync(dir, { recursive: true }); } catch { /* writeAtomic will fail quietly */ }
      writeAtomic(file, JSON.stringify(snap) + "\n");
    }
    line = formatLine(snap, now);
  } catch { /* keep the fallback line */ }
  const chain = env.LLM_DASHBOARD_CHAIN;
  if (chain && chain.trim() && !env.LLM_DASHBOARD_CHAINED) {
    const out = runChain(chain, raw, env);
    if (out !== null) return out;
  }
  return line.replace(/[\r\n]+/g, " ");
}

function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (stdin.isTTY) return resolve("");
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { stdin.pause(); stdin.destroy(); } catch { /* ignore */ }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(done, timeoutMs);
    stdin.on("data", (c: Buffer) => { size += c.length; if (size <= MAX_STDIN) chunks.push(c); else done(); });
    stdin.on("end", done);
    stdin.on("error", done);
  });
}

/** Entry point for `llm-dashboard statusline`. */
export async function runStatuslineCli(): Promise<void> {
  let out = "llm-dashboard";
  try { out = handleStatusline(await readStdin(1000)); } catch { /* print the fallback */ }
  process.stdout.write(out + "\n", () => process.exit(0));
}

// ---- `llm-dashboard setup-statusline` ----

function claudeSettingsPath(env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}

const fwd = (p: string) => p.replace(/\\/g, "/");
const quoteArg = (p: string) => (/[\s"'&|<>()$`;]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);

/** Command for settings.json: `node <cli> statusline`. Bare `node` + quoted later args works in Git Bash, PowerShell, cmd and sh. */
export function statuslineCommand(cliPath: string): string {
  const ts = /\.ts$/.test(cliPath) ? "--experimental-strip-types --no-warnings " : "";
  return `node ${ts}${quoteArg(fwd(cliPath))} statusline`;
}

/** Text printed by `llm-dashboard setup-statusline`. Reads (never writes) Claude Code's settings.json. */
export function setupStatuslineText(cliPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const settingsPath = claudeSettingsPath(env);
  const settings = obj(readJsonFile(settingsPath));
  const existing = str(obj(settings?.statusLine)?.command);
  const command = statuslineCommand(cliPath);
  const snippet = JSON.stringify({ statusLine: { type: "command", command, padding: 0 } }, null, 2);
  const lines = [
    "Show exact plan usage (5-hour and weekly %) in llm-dashboard.",
    "",
    `Add this key to ${settingsPath} (llm-dashboard never edits that file):`,
    "",
    snippet,
    "",
  ];
  if (existing && /\bstatusline\b/.test(existing) && /llm-dashboard|cli\.(js|ts)/.test(existing)) {
    lines.push("Your status line already runs llm-dashboard. Nothing to do.", "");
  } else if (existing) {
    lines.push(
      "You already have a status line. To keep it, also add this top-level key; llm-dashboard runs",
      "that command with the same input and prints its output instead of its own line:",
      "",
      JSON.stringify({ env: { LLM_DASHBOARD_CHAIN: existing } }, null, 2),
      "",
      "(Or put it in the command itself, in Git Bash/sh syntax:",
      `  LLM_DASHBOARD_CHAIN=${JSON.stringify(existing)} ${command} )`,
      "",
    );
  } else {
    lines.push(
      "Already using another status line command? Keep it by also setting",
      '  "env": { "LLM_DASHBOARD_CHAIN": "<that command>" }',
      "and llm-dashboard will run it with the same input and print its output instead.",
      "",
    );
  }
  if (/[\\/]_npx[\\/]/.test(cliPath)) {
    lines.push("Note: this path is in the npx cache and may disappear. Install for good with", "  npm i -g llm-dashboard", "then run llm-dashboard setup-statusline again.", "");
  }
  lines.push(
    "Notes",
    "  - Status line output only appears in Claude Code's terminal UI. It is not sent to the",
    "    model and uses no tokens.",
    "  - Claude Code sends plan usage only to claude.ai Pro/Max/Ultra subscribers, after the first",
    "    response of a session, and re-runs the status line when new messages arrive.",
    `  - The latest values are saved to ${fwd(join(defaultConfigDir(), STATUSLINE_FILE))}.`,
    "",
  );
  return lines.join("\n");
}
