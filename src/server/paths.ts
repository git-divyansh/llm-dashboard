import { existsSync, readdirSync } from "node:fs";
import { homedir, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Package root: works from src/server (dev) and dist/server (built). */
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const webRoot = join(packageRoot, "dist", "web");

export function defaultProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_TRACKER_PROJECTS_DIR) return env.CLAUDE_TRACKER_PROJECTS_DIR;
  if (env.CLAUDE_CONFIG_DIR) return join(env.CLAUDE_CONFIG_DIR, "projects");
  return join(homedir(), ".claude", "projects");
}

export function defaultConfigDir(): string {
  return join(homedir(), ".llm-dashboard");
}

/** Claude Code's folder naming: every non-alphanumeric char of the cwd becomes '-'.
 *  e.g. "z:\Projects\claude-tracker" -> "z--Projects-claude-tracker". */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Find the projects/ folder matching cwd (or its nearest ancestor), case-insensitively. */
export function findDefaultProject(projectsDir: string, cwd: string): string | null {
  let names: string[];
  try {
    names = readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return null; }
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  let dir = resolve(cwd);
  for (;;) {
    const hit = byLower.get(encodeProjectDir(dir).toLowerCase());
    if (hit && existsSync(join(projectsDir, hit))) return hit;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// ---- transcript folder auto-detection ----

export interface ProjectsDirCandidate {
  dir: string;
  /** Human-readable reason this folder was considered. */
  source: string;
  /** Number of session transcripts (*.jsonl one level down); -1 if the folder doesn't exist. */
  sessions: number;
}

export function isWsl(): boolean {
  return process.platform === "linux" && (!!process.env.WSL_DISTRO_NAME || /microsoft/i.test(release()));
}

/** Count *.jsonl transcripts in <dir>/<project>/; -1 if dir is missing or unreadable. */
export function countSessionFiles(dir: string): number {
  let subs;
  try { subs = readdirSync(dir, { withFileTypes: true }); } catch { return -1; }
  let n = 0;
  for (const d of subs) {
    if (!d.isDirectory()) continue;
    try { n += readdirSync(join(dir, d.name)).filter((f) => f.endsWith(".jsonl")).length; } catch { /* skip */ }
  }
  return n;
}

/** On WSL, Claude Code installed on the Windows side keeps transcripts under /mnt/c/Users/<you>/.claude/projects. */
function windowsSideDirs(): string[] {
  const root = "/mnt/c/Users";
  const skip = new Set(["public", "default", "default user", "all users", "defaultapppool", "wdagutilityaccount"]);
  let users: string[];
  try { users = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !skip.has(d.name.toLowerCase())).map((d) => d.name); }
  catch { return []; }
  return users.map((u) => join(root, u, ".claude", "projects")).filter((p) => existsSync(p));
}

/** Folders that may hold Claude Code transcripts, most specific first (deduplicated). */
export function projectsDirCandidates(env: NodeJS.ProcessEnv = process.env): ProjectsDirCandidate[] {
  const raw: { dir: string; source: string }[] = [];
  if (env.CLAUDE_CONFIG_DIR) raw.push({ dir: join(env.CLAUDE_CONFIG_DIR, "projects"), source: "CLAUDE_CONFIG_DIR" });
  raw.push({ dir: join(homedir(), ".claude", "projects"), source: "~/.claude/projects" });
  if (isWsl()) for (const d of windowsSideDirs()) raw.push({ dir: d, source: "Windows side (WSL)" });
  const seen = new Set<string>();
  const out: ProjectsDirCandidate[] = [];
  for (const c of raw) {
    const dir = resolve(c.dir);
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c, dir, sessions: countSessionFiles(dir) });
  }
  return out;
}

export interface ProjectsDirChoice {
  /** Folder to read, or null if none was found. */
  dir: string | null;
  source: string;
  sessions: number;
  /** Other folders that also hold sessions (shown as a hint). */
  others: ProjectsDirCandidate[];
  /** Every folder that was checked (for the "nothing found" message). */
  looked: string[];
}

/** Pick the transcripts folder: explicit flag/env wins; otherwise the first candidate with sessions, else the first that exists. */
export function chooseProjectsDir(explicit?: string, env: NodeJS.ProcessEnv = process.env): ProjectsDirChoice {
  const forced = explicit ?? env.CLAUDE_TRACKER_PROJECTS_DIR;
  if (forced) {
    const dir = resolve(forced);
    return { dir, source: explicit ? "--projects-dir" : "CLAUDE_TRACKER_PROJECTS_DIR", sessions: countSessionFiles(dir), others: [], looked: [dir] };
  }
  const cands = projectsDirCandidates(env);
  const looked = cands.map((c) => c.dir);
  const pick = cands.find((c) => c.sessions > 0) ?? cands.find((c) => c.sessions >= 0);
  if (!pick) return { dir: null, source: "", sessions: -1, others: [], looked };
  return { dir: pick.dir, source: pick.source, sessions: pick.sessions, others: cands.filter((c) => c !== pick && c.sessions > 0), looked };
}
