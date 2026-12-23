// Project identity: keeps a project's history together when its folder is renamed or moved.
// Claude Code names ~/.claude/projects/<folder> after the cwd, so a rename starts a new folder.
// We identify the repo behind each folder without running git (read .git/config, refs, loose objects),
// remember it in ~/.llm-dashboard/projects.json while the folder exists, and group folders by it.
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import type { MergeSuggestion, Project, ProjectIdentityStore } from "../shared/types.ts";
import { encodeProjectDir, isWsl } from "./paths.ts";

export type IdentitySource = "git-remote" | "git-root-commit";
export interface RepoIdentity { key: string; source: IdentitySource }
export type PathState = "exists" | "missing" | "unknown";
export interface CwdProbe { state: PathState; gitRoot: string | null; identity: RepoIdentity | null }

/** Bad input from an API caller (maps to HTTP 400). */
export class ProjectInputError extends Error {}

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_WALK = 2000;           // loose commits followed before giving up on the root commit
const RECONFIRM_MS = 7 * 86_400_000;

// ---------------- remote URLs ----------------

/** "https://u@GitHub.com/o/r.git", "git@github.com:o/r", "ssh://git@github.com:22/o/r/" -> "github.com/o/r".
 *  Returns null for local-path remotes (not a stable identity). Credentials and ports are dropped. */
export function normalizeRemoteUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (scheme) {
    if (scheme[1].toLowerCase() === "file") return null;
    let u: URL;
    try { u = new URL(s); } catch { return null; }
    host = u.hostname;
    path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* keep encoded */ }
  } else {
    if (/^[a-zA-Z]:[\\/]/.test(s) || /^[./\\~]/.test(s)) return null;
    const m = /^(?:[^@/\s]+@)?([^:/\s]+):(.*)$/.exec(s); // scp-like [user@]host:path
    if (!m) return null;
    host = m[1];
    path = m[2];
  }
  host = host.toLowerCase();
  path = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return host && path ? `${host}/${path}` : null;
}

/** Remote URLs per remote name from a git config file (first url wins). */
export function parseGitConfigRemotes(text: string): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  let section: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const m = /^\[\s*remote\s+"((?:[^"\\]|\\.)*)"\s*\]/i.exec(line);
      section = m ? m[1].replace(/\\(.)/g, "$1") : null;
      continue;
    }
    if (section === null) continue;
    const kv = /^url\s*=\s*(.*)$/i.exec(line);
    if (!kv || out.some((r) => r.name === section)) continue;
    let v = kv[1].trim();
    if (v.startsWith('"')) { const end = v.indexOf('"', 1); v = end > 0 ? v.slice(1, end) : v.slice(1); }
    else v = v.replace(/\s[#;].*$/, "").trim();
    if (v) out.push({ name: section, url: v });
  }
  return out;
}

/** Display name for an identity key: repo name for a remote at the repo root, else null. */
export function repoNameFromKey(key: string | null): string | null {
  if (!key?.startsWith("git:") || key.includes("#")) return null;
  return key.slice(key.lastIndexOf("/") + 1) || null;
}

// ---------------- git dir discovery (no git binary) ----------------

export interface GitDirs { root: string; gitDir: string; commonDir: string }

/** Walk up from `start` to the first folder with a .git dir or a .git file ("gitdir: ..."). */
export async function findGitDirs(start: string): Promise<GitDirs | null> {
  let dir = resolve(start);
  for (;;) {
    const dotgit = join(dir, ".git");
    const st = await stat(dotgit).catch(() => null);
    let gitDir: string | null = null;
    if (st?.isDirectory()) gitDir = dotgit;
    else if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotgit, "utf8").catch(() => ""));
      if (m) gitDir = resolve(dir, m[1]);
    }
    if (gitDir) {
      const common = (await readFile(join(gitDir, "commondir"), "utf8").catch(() => "")).trim(); // linked worktrees
      return { root: dir, gitDir, commonDir: common ? resolve(gitDir, common) : gitDir };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readRemoteKey(g: GitDirs): Promise<string | null> {
  const remotes = parseGitConfigRemotes(await readFile(join(g.commonDir, "config"), "utf8").catch(() => ""));
  const rank = (n: string) => (n === "origin" ? 0 : n === "upstream" ? 1 : 2);
  for (const r of [...remotes].sort((a, b) => rank(a.name) - rank(b.name))) {
    const url = normalizeRemoteUrl(r.url);
    if (url) return url;
  }
  return null;
}

async function firstLine(file: string, max = 4096): Promise<string | null> {
  const fh = await open(file, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(max);
    const { bytesRead } = await fh.read(buf, 0, max, 0);
    const s = buf.subarray(0, bytesRead).toString("utf8");
    const i = s.indexOf("\n");
    return i >= 0 ? s.slice(0, i) : s;
  } finally { await fh.close(); }
}

async function resolveRef(g: GitDirs, ref: string, depth = 0): Promise<string | null> {
  if (depth > 5 || ref.includes("..")) return null;
  for (const base of new Set([g.gitDir, g.commonDir])) {
    const v = (await readFile(join(base, ref), "utf8").catch(() => "")).trim();
    if (SHA_RE.test(v)) return v;
    const sym = /^ref:\s*(\S+)$/.exec(v);
    if (sym) return resolveRef(g, sym[1], depth + 1);
  }
  const packed = await readFile(join(g.commonDir, "packed-refs"), "utf8").catch(() => "");
  for (const line of packed.split(/\r?\n/)) {
    const [sha, name] = line.split(" ");
    if (name === ref && SHA_RE.test(sha)) return sha;
  }
  return null;
}

async function looseCommitParents(objectsDir: string, sha: string): Promise<string[] | null> {
  const buf = await readFile(join(objectsDir, sha.slice(0, 2), sha.slice(2))).catch(() => null);
  if (!buf) return null; // packed (or missing): give up
  let raw: Buffer;
  try { raw = inflateSync(buf, { maxOutputLength: 1 << 20 }); } catch { return null; }
  const nul = raw.indexOf(0);
  if (nul < 0 || !raw.subarray(0, nul).toString("latin1").startsWith("commit ")) return null;
  const parents: string[] = [];
  for (const l of raw.subarray(nul + 1).toString("utf8").split("\n")) {
    if (l === "") break; // end of headers
    if (l.startsWith("parent ")) parents.push(l.slice(7).trim());
  }
  return parents;
}

/** Root commit of HEAD: the reflog's "commit (initial)" entry, else walk first parents through loose objects. */
export async function readRootCommit(g: GitDirs): Promise<string | null> {
  for (const log of new Set([join(g.commonDir, "logs", "HEAD"), join(g.gitDir, "logs", "HEAD")])) {
    const m = /^0+ ([0-9a-f]{40}|[0-9a-f]{64}) [^\t]*\tcommit \(initial\)/.exec((await firstLine(log)) ?? "");
    if (m) return m[1];
  }
  const head = (await readFile(join(g.gitDir, "HEAD"), "utf8").catch(() => "")).trim();
  const sym = /^ref:\s*(\S+)$/.exec(head);
  let sha: string | null = SHA_RE.test(head) ? head : sym ? await resolveRef(g, sym[1]) : null;
  const objects = join(g.commonDir, "objects");
  for (let i = 0; sha && i < MAX_WALK; i++) {
    const parents = await looseCommitParents(objects, sha);
    if (!parents) return null;
    if (!parents.length) return sha;
    sha = parents[0];
  }
  return null;
}

/** Map a logged cwd to a path we can check here (Windows <-> WSL), or null if it can't be checked. */
let wslCached: boolean | null = null;
export function toLocalPath(p: string, platform: NodeJS.Platform = process.platform, wsl = (wslCached ??= isWsl())): string | null {
  const win = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(p);
  if (platform === "win32") {
    if (win || p.startsWith("\\\\")) return p;
    const mnt = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
    return mnt ? `${mnt[1].toUpperCase()}:\\${(mnt[2] ?? "").replace(/\//g, "\\")}` : null;
  }
  if (win) return wsl ? `/mnt/${win[1].toLowerCase()}/${(win[2] ?? "").replace(/\\/g, "/")}` : null;
  return p.startsWith("/") ? p : null;
}

/** Does the folder exist, is it in a git repo, and what identifies that repo?
 *  Key: "git:<remote>" or "git-root:<sha>", plus "#<subdir>" when cwd is below the repo root
 *  (so a dotfiles repo at ~ or a monorepo doesn't swallow unrelated folders). */
export async function probeCwd(cwd: string): Promise<CwdProbe> {
  const local = toLocalPath(cwd);
  if (!local) return { state: "unknown", gitRoot: null, identity: null };
  let st;
  try { st = await stat(local); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown", gitRoot: null, identity: null };
  }
  if (!st.isDirectory()) return { state: "missing", gitRoot: null, identity: null };
  const g = await findGitDirs(local).catch(() => null);
  if (!g) return { state: "exists", gitRoot: null, identity: null };
  const sub = relative(g.root, resolve(local)).replace(/\\/g, "/").toLowerCase();
  const suffix = sub ? `#${sub}` : "";
  const url = await readRemoteKey(g).catch(() => null);
  if (url) return { state: "exists", gitRoot: g.root, identity: { key: `git:${url}${suffix}`, source: "git-remote" } };
  const root = await readRootCommit(g).catch(() => null);
  if (root) return { state: "exists", gitRoot: g.root, identity: { key: `git-root:${root}${suffix}`, source: "git-root-commit" } };
  return { state: "exists", gitRoot: g.root, identity: null };
}

// ---------------- per-folder stats -> identities (cached, persisted) ----------------

export interface DirStats {
  projectDir: string;
  /** Distinct cwds from this folder's sessions, most recent first. */
  cwds: { path: string; last: string }[];
  sessions: number;
  lastActivity: string | null;
  isLive: boolean;
}

export interface DirIdentity {
  key: string | null;
  source: IdentitySource | null;
  /** Whether the folder's recorded cwd still exists on disk (checked once per startup). */
  state: PathState;
  /** Key came from projects.json (folder gone or unreadable), not from disk. */
  remembered: boolean;
}

function emptyStore(): ProjectIdentityStore { return { identities: {}, manual: {}, dismissed: [] }; }

function sanitize(raw: unknown): ProjectIdentityStore {
  const out = emptyStore();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.identities && typeof r.identities === "object") {
    for (const [dir, v] of Object.entries(r.identities as Record<string, unknown>)) {
      const e = v as Record<string, unknown> | null;
      if (e && typeof e.key === "string" && (e.source === "git-remote" || e.source === "git-root-commit")) {
        out.identities[dir] = { key: e.key, source: e.source, cwd: typeof e.cwd === "string" ? e.cwd : "", seenAt: typeof e.seenAt === "string" ? e.seenAt : "" };
      }
    }
  }
  if (r.manual && typeof r.manual === "object") {
    for (const [dir, v] of Object.entries(r.manual as Record<string, unknown>)) if (typeof v === "string" && v) out.manual[dir] = v;
  }
  if (Array.isArray(r.dismissed)) out.dismissed = [...new Set(r.dismissed.filter((x): x is string => typeof x === "string"))];
  return out;
}

function keyCI<T>(rec: Record<string, T>, k: string): string | undefined {
  if (k in rec) return k;
  const lk = k.toLowerCase();
  return Object.keys(rec).find((x) => x.toLowerCase() === lk);
}

export function pairKey(a: string, b: string): string { return [a, b].sort().join("|"); }

/** Loads/saves projects.json and resolves each folder's identity once (again only if its cwds change). */
export class ProjectIdentities {
  readonly file: string | null;
  private data: ProjectIdentityStore = emptyStore();
  private loading: Promise<void> | null = null;
  private cache = new Map<string, { sig: string; value: DirIdentity }>();
  private inflight = new Map<string, Promise<DirIdentity>>();
  private saving: Promise<void> = Promise.resolve();
  private dirty = false;
  private ver = 0;
  private log: (m: string) => void;

  /** file = path of projects.json, or null to keep everything in memory. */
  constructor(file: string | null, log: (m: string) => void = (m) => console.error(m)) {
    this.file = file;
    this.log = log;
  }

  /** Bumped when grouping inputs change (identities or user edits). */
  get version(): number { return this.ver; }
  get manual(): Readonly<Record<string, string>> { return this.data.manual; }
  get dismissed(): ReadonlySet<string> { return new Set(this.data.dismissed); }
  get identities(): Readonly<ProjectIdentityStore["identities"]> { return this.data.identities; }

  async resolve(dirs: DirStats[]): Promise<Map<string, DirIdentity>> {
    await this.load();
    const out = new Map<string, DirIdentity>();
    await Promise.all(dirs.map(async (d) => {
      const sig = d.cwds.map((c) => c.path).sort().join("\n");
      const ck = d.projectDir.toLowerCase();
      const hit = this.cache.get(ck);
      if (hit && hit.sig === sig) { out.set(d.projectDir, hit.value); return; }
      const fk = `${ck}\n${sig}`;
      let p = this.inflight.get(fk);
      if (!p) {
        p = this.resolveDir(d, sig).finally(() => this.inflight.delete(fk));
        this.inflight.set(fk, p);
      }
      out.set(d.projectDir, await p);
    }));
    if (this.dirty) await this.save().catch((e) => this.log(`[llm-dashboard] could not save ${this.file}: ${(e as Error).message}`));
    return out;
  }

  /** Apply a user edit (merge/unmerge/dismiss) and persist it. */
  async update(fn: (d: ProjectIdentityStore) => void): Promise<void> {
    await this.load();
    fn(this.data);
    this.data.dismissed = [...new Set(this.data.dismissed)];
    this.ver++;
    this.dirty = true;
    await this.save();
  }

  private async resolveDir(d: DirStats, sig: string): Promise<DirIdentity> {
    const want = d.projectDir.toLowerCase();
    const launch = d.cwds.filter((c) => encodeProjectDir(c.path).toLowerCase() === want).map((c) => c.path);
    const ordered = [...new Set([...launch, ...d.cwds.map((c) => c.path)])];
    let state: PathState = "missing";
    let unknown = ordered.length === 0;
    let live: RepoIdentity | null = null;
    let liveCwd = "";
    let inRepo = false;
    for (const cwd of ordered) { // the first cwd that still exists decides
      const p = await probeCwd(cwd).catch((): CwdProbe => ({ state: "unknown", gitRoot: null, identity: null }));
      if (p.state === "unknown") { unknown = true; continue; }
      if (p.state === "missing") continue;
      state = "exists"; live = p.identity; liveCwd = cwd; inRepo = !!p.gitRoot;
      break;
    }
    if (state !== "exists" && unknown) state = "unknown";

    const prevKey = keyCI(this.data.identities, d.projectDir);
    const prev = prevKey ? this.data.identities[prevKey] : undefined;
    let value: DirIdentity;
    if (live) {
      value = { key: live.key, source: live.source, state, remembered: false };
      const stale = !prev || prev.key !== live.key || prev.source !== live.source || prev.cwd !== liveCwd ||
        !(Date.now() - Date.parse(prev.seenAt) < RECONFIRM_MS);
      if (stale) {
        if (prevKey && prevKey !== d.projectDir) delete this.data.identities[prevKey];
        this.data.identities[d.projectDir] = { key: live.key, source: live.source, cwd: liveCwd, seenAt: new Date().toISOString() };
        this.dirty = true;
      }
    } else if (prev && (state !== "exists" || inRepo)) {
      // Folder renamed/moved away (or repo unreadable right now): use what we saw while it existed.
      value = { key: prev.key, source: prev.source, state, remembered: true };
    } else {
      if (prevKey && state === "exists") { delete this.data.identities[prevKey]; this.dirty = true; } // no longer a repo
      value = { key: null, source: null, state, remembered: false };
    }
    const old = this.cache.get(want)?.value;
    if (!old || old.key !== value.key || old.state !== value.state) this.ver++;
    this.cache.set(want, { sig, value });
    return value;
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      if (!this.file) return;
      let text: string;
      try { text = await readFile(this.file, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`[llm-dashboard] could not read ${this.file}: ${(e as Error).message}`);
        return;
      }
      try { this.data = sanitize(JSON.parse(text)); } catch (e) {
        this.log(`[llm-dashboard] ${this.file} is not valid JSON (${(e as Error).message}); saved a copy as projects.json.bak`);
        await copyFile(this.file, this.file + ".bak").catch(() => {});
      }
    })();
    return this.loading;
  }

  private save(): Promise<void> {
    const file = this.file;
    if (!file) { this.dirty = false; return Promise.resolve(); }
    const run = async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const text = JSON.stringify(this.data, null, 2) + "\n";
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, text);
      try { await rename(tmp, file); } catch { await writeFile(file, text); await rm(tmp, { force: true }); }
    };
    this.saving = this.saving.catch(() => {}).then(run);
    return this.saving;
  }
}

// ---------------- grouping ----------------

/** Manual overrides > same identity key > single folder. */
export function groupProjects(dirs: DirStats[], ids: Map<string, DirIdentity>, manual: Readonly<Record<string, string>>): Project[] {
  const byLower = new Map(dirs.map((d) => [d.projectDir.toLowerCase(), d]));
  const manualLower = new Map(Object.entries(manual).map(([k, v]) => [k.toLowerCase(), v]));
  const autoId = (dir: string) => ids.get(dir)?.key ?? `dir:${dir}`;
  const groupOf = (dir: string, seen: string[] = []): { id: string; manual: boolean } => {
    const t = manualLower.get(dir.toLowerCase());
    if (!t) return { id: autoId(dir), manual: false };
    if (t.toLowerCase() === `dir:${dir}`.toLowerCase()) return { id: `dir:${dir}`, manual: true }; // explicitly standalone
    if (t.startsWith("dir:")) {
      const target = byLower.get(t.slice(4).toLowerCase());
      if (target) {
        if (seen.includes(target.projectDir)) return { id: `dir:${[...seen, dir].sort()[0]}`, manual: true }; // cycle
        return { id: groupOf(target.projectDir, [...seen, dir]).id, manual: true };
      }
    }
    return { id: t, manual: true };
  };

  const groups = new Map<string, { members: DirStats[]; manual: boolean }>();
  for (const d of dirs) {
    const g = groupOf(d.projectDir);
    let e = groups.get(g.id);
    if (!e) { e = { members: [], manual: false }; groups.set(g.id, e); }
    e.members.push(d);
    if (g.manual) e.manual = true;
  }

  const out: Project[] = [];
  for (const [id, g] of groups) {
    const members = g.members.sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
    const cwdLast = new Map<string, string>();
    for (const m of members) for (const c of m.cwds) if ((cwdLast.get(c.path) ?? "") <= c.last) cwdLast.set(c.path, c.last);
    const cwds = [...cwdLast].sort((a, b) => b[1].localeCompare(a[1])).map(([p]) => p);
    const repoName = id.startsWith("alias:") ? id.slice(6) : repoNameFromKey(id) ?? members.map((m) => repoNameFromKey(ids.get(m.projectDir)?.key ?? null)).find(Boolean);
    const latest = members.find((m) => m.cwds.length);
    const latestLaunch = latest && (latest.cwds.find((c) => encodeProjectDir(c.path).toLowerCase() === latest.projectDir.toLowerCase()) ?? latest.cwds[0]);
    // Prefer the folder name the user sees on disk (latest launch); fall back to the repo name.
    const name = (latestLaunch ? baseName(latestLaunch.path) : "") || repoName || members[0].projectDir;
    const mergedBy: Project["mergedBy"] = members.length === 1 ? "single" : g.manual ? "manual"
      : id.startsWith("git-root:") ? "git-root-commit" : id.startsWith("git:") ? "git-remote" : "manual";
    out.push({
      id, name,
      projectDir: members[0].projectDir,
      projectDirs: members.map((m) => m.projectDir),
      cwd: cwds[0] ?? null,
      cwds,
      mergedBy,
      sessions: members.reduce((s, m) => s + m.sessions, 0),
      lastActivity: members[0].lastActivity,
      isLive: members.some((m) => m.isLive),
    });
  }
  return out.sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
}

/** Last path segment of a Windows or POSIX path. */
export function baseName(p: string): string {
  return basename(p.replace(/\\/g, "/").replace(/\/+$/, ""));
}

const normBase = (p: string) => baseName(p).toLowerCase().replace(/[\s._-]+/g, "-");

// ---------------- suggestions ----------------

/** Folders that look like one project after a rename: same folder name (case/separator-insensitive).
 *  high = one side's path no longer exists; medium = both exist. Skips dismissed pairs and pairs whose
 *  repo identities prove they're different repos. projectIds[0] is the suggested merge target. */
export function suggestMerges(projects: Project[], ids: Map<string, DirIdentity>, dismissed: ReadonlySet<string>): MergeSuggestion[] {
  const info = projects.filter((p) => p.cwds.length).map((p) => {
    const states = p.projectDirs.map((d) => ids.get(d)?.state ?? "unknown");
    const state: PathState = states.includes("exists") ? "exists" : states.includes("unknown") ? "unknown" : "missing";
    const keys = new Map<string, Set<string>>(); // source -> repo-root keys
    const allKeys = new Set<string>();
    for (const d of p.projectDirs) {
      const id = ids.get(d);
      if (!id?.key || !id.source) continue;
      allKeys.add(id.key);
      if (id.key.includes("#")) continue;
      if (!keys.has(id.source)) keys.set(id.source, new Set());
      keys.get(id.source)!.add(id.key);
    }
    const bases = new Map<string, string>(); // normalized -> display
    for (const c of p.cwds) { const b = baseName(c); if (b && !bases.has(normBase(c))) bases.set(normBase(c), b); }
    return { p, state, keys, allKeys, bases };
  });

  const out: (MergeSuggestion & { _last: string })[] = [];
  for (let i = 0; i < info.length; i++) {
    for (let j = i + 1; j < info.length; j++) {
      const a = info[i], b = info[j];
      const shared = [...a.bases.keys()].find((k) => b.bases.has(k));
      if (!shared) continue;
      if (dismissed.has(pairKey(a.p.id, b.p.id))) continue;
      if ([...a.allKeys].some((k) => b.allKeys.has(k))) continue; // same repo kept apart on purpose (unmerged)
      let differentRepos = false;
      for (const [src, ka] of a.keys) { const kb = b.keys.get(src); if (kb && ![...ka].some((k) => kb.has(k))) differentRepos = true; }
      if (differentRepos) continue;
      const gone = [a, b].filter((x) => x.state === "missing");
      // Target: a project that still exists, else the most recent one.
      const [target, other] = gone.length === 1 ? (gone[0] === a ? [b, a] : [a, b])
        : (a.p.lastActivity ?? "") >= (b.p.lastActivity ?? "") ? [a, b] : [b, a];
      const label = a.bases.get(shared)!;
      out.push({
        projectIds: [target.p.id, other.p.id],
        confidence: gone.length ? "high" : "medium",
        reason: gone.length
          ? `same folder name '${label}'; old path ${(gone.length === 1 ? gone[0] : other).p.cwd} no longer exists`
          : `same folder name '${label}' in two locations (${target.p.cwd}, ${other.p.cwd})`,
        _last: [a.p.lastActivity ?? "", b.p.lastActivity ?? ""].sort().pop()!,
      });
    }
  }
  return out
    .sort((x, y) => (x.confidence === y.confidence ? y._last.localeCompare(x._last) : x.confidence === "high" ? -1 : 1))
    .map(({ _last, ...s }) => s);
}
