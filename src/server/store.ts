import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { MergeSuggestion, Project, SessionDetail, SessionSummary } from "../shared/types.ts";
import { listSessionFiles, parseSession, summarize } from "./data.ts";
import { groupProjects, pairKey, ProjectIdentities, ProjectInputError, suggestMerges, type DirIdentity, type DirStats } from "./identity.ts";
import { weighted, type UsagePoint } from "./limits.ts";

interface Entry {
  sessionId: string;
  projectDir: string;
  file: string;
  /** Signature (mtime+size) of main + subagent files at last parse. */
  parsedSig: string | null;
  /** Signature last observed on disk (events fire only when this changes). */
  seenSig: string;
  /** Latest mtime seen across main + subagent files. */
  mtimeMs: number;
  detail: SessionDetail | null;
  summary: SessionSummary | null;
  dirty: boolean;
}

export type Change = "session-added" | "session-updated";

const LIVE_MS = 120_000;

/** In-memory cache: sessionId -> parsed detail, re-parsed lazily when file mtimes change. */
export class Store {
  readonly projectsDir: string;
  private entries = new Map<string, Entry>();
  private inflight = new Map<string, Promise<void>>();
  private usageCache: { version: number; points: UsagePoint[] } | null = null;
  private version = 0;
  readonly identities: ProjectIdentities;

  /** configDir: where projects.json (folder identities + manual merges) lives; omit to keep them in memory. */
  constructor(projectsDir: string, opts: { configDir?: string | null } = {}) {
    this.projectsDir = projectsDir;
    this.identities = new ProjectIdentities(opts.configDir ? join(opts.configDir, "projects.json") : null);
  }

  get size(): number { return this.entries.size; }

  has(sessionId: string): boolean { return this.entries.has(sessionId); }

  /** Discover all sessions and parse them (bounded concurrency). */
  async indexAll(concurrency = 8): Promise<void> {
    await this.scan();
    const queue = [...this.entries.values()];
    const worker = async () => {
      for (let e = queue.shift(); e; e = queue.shift()) await this.ensureParsed(e);
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  /** Compare disk with cache; returns sessions that were added or changed. Used by the poller and as a watcher fallback. */
  async scan(): Promise<{ type: Change; sessionId: string; projectDir: string }[]> {
    const changes: { type: Change; sessionId: string; projectDir: string }[] = [];
    const files = await listSessionFiles(this.projectsDir);
    const seen = new Set<string>();
    for (const f of files) {
      seen.add(f.sessionId);
      const c = await this.touch(f.projectDir, f.sessionId, f.file);
      if (c) changes.push({ type: c, sessionId: f.sessionId, projectDir: f.projectDir });
    }
    for (const id of [...this.entries.keys()]) if (!seen.has(id)) { this.entries.delete(id); this.version++; }
    return changes;
  }

  /** Re-check one session after a file event. Returns what changed, or null. */
  async touch(projectDir: string, sessionId: string, file = join(this.projectsDir, projectDir, sessionId + ".jsonl")): Promise<Change | null> {
    const sig = await this.signature(file, sessionId);
    const existing = this.entries.get(sessionId);
    if (!sig) {
      if (existing) { this.entries.delete(sessionId); this.version++; }
      return null;
    }
    if (!existing) {
      this.entries.set(sessionId, { sessionId, projectDir, file, parsedSig: null, seenSig: sig.sig, mtimeMs: sig.mtimeMs, detail: null, summary: null, dirty: true });
      this.version++;
      return "session-added";
    }
    existing.mtimeMs = sig.mtimeMs;
    if (sig.sig === existing.seenSig) return null;
    existing.seenSig = sig.sig;
    if (sig.sig === existing.parsedSig) return null;
    existing.dirty = true;
    return "session-updated";
  }

  /** project: a Project.id (all its folders) or a raw projectDir (that folder only). */
  async listSummaries(project?: string): Promise<SessionSummary[]> {
    const dirs = project ? await this.dirsFor(project) : null;
    const wanted = [...this.entries.values()].filter((e) => !dirs || dirs.has(e.projectDir.toLowerCase()));
    await Promise.all(wanted.filter((e) => e.dirty || !e.summary).map((e) => this.ensureParsed(e)));
    const out: SessionSummary[] = [];
    for (const e of wanted) if (e.summary) out.push({ ...e.summary, isLive: Date.now() - e.mtimeMs < LIVE_MS });
    return out.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  }

  async getDetail(sessionId: string): Promise<SessionDetail | null> {
    let e = this.entries.get(sessionId);
    if (!e) {
      await this.scan(); // maybe a brand-new session the watcher hasn't reported yet
      e = this.entries.get(sessionId);
      if (!e) return null;
    }
    // Cheap mtime check on every request so a missed watch event can't serve stale data.
    await this.touch(e.projectDir, e.sessionId, e.file);
    e = this.entries.get(sessionId);
    if (!e) return null;
    await this.ensureParsed(e);
    return e.detail ? { ...e.detail, isLive: Date.now() - e.mtimeMs < LIVE_MS } : null;
  }

  async listProjects(): Promise<Project[]> {
    await this.listSummaries();
    return (await this.groups()).projects;
  }

  async projectSuggestions(): Promise<MergeSuggestion[]> {
    await this.listSummaries();
    const { projects, ids } = await this.groups();
    return suggestMerges(projects, ids, this.identities.dismissed);
  }

  /** Project.id of the group containing this folder, or null if it has no sessions. */
  async projectIdForDir(projectDir: string): Promise<string | null> {
    const want = projectDir.toLowerCase();
    return (await this.groups()).projects.find((p) => p.projectDirs.some((d) => d.toLowerCase() === want))?.id ?? null;
  }

  /** Merge folders (or whole projects, by id) into project `into`. Returns the new project list. */
  async mergeProjects(into: unknown, dirs: unknown): Promise<Project[]> {
    await this.listSummaries();
    const { projects, ids } = await this.groups();
    if (typeof into !== "string" || !into || into.length > 1000) throw new ProjectInputError("into must be a project id");
    const dirOf = this.dirLookup(projects);
    let target = into;
    if (into.startsWith("dir:")) {
      const d = dirOf.get(into.slice(4).toLowerCase());
      if (!d) throw new ProjectInputError(`unknown project folder in 'into': ${into.slice(4)}`);
      target = `dir:${d}`;
    } else if (!into.startsWith("alias:") && !projects.some((p) => p.id === into)) {
      throw new ProjectInputError(`unknown project id: ${into}`);
    }
    if (target === "alias:") throw new ProjectInputError("alias needs a name");
    if (!Array.isArray(dirs) || dirs.length === 0 || dirs.length > 500 || !dirs.every((d) => typeof d === "string" && d)) {
      throw new ProjectInputError("dirs must be a non-empty array of projectDirs or project ids");
    }
    const expanded = new Set<string>();
    for (const d of dirs as string[]) {
      const proj = projects.find((p) => p.id === d);
      if (proj) { proj.projectDirs.forEach((x) => expanded.add(x)); continue; }
      const canon = dirOf.get(d.toLowerCase());
      if (!canon) throw new ProjectInputError(`unknown projectDir: ${d}`);
      expanded.add(canon);
    }
    const intoProject = projects.find((p) => p.id === target) ?? (target.startsWith("dir:") ? projects.find((p) => p.projectDirs.includes(target.slice(4))) : undefined);
    const skip = new Set(intoProject?.projectDirs ?? []);
    await this.identities.update((s) => {
      for (const d of expanded) {
        if (skip.has(d)) continue;
        for (const k of Object.keys(s.manual)) if (k.toLowerCase() === d.toLowerCase()) delete s.manual[k];
        if ((ids.get(d)?.key ?? `dir:${d}`) !== target) s.manual[d] = target;
      }
    });
    return this.listProjects();
  }

  /** Split one folder out of its project. Returns the new project list, or null if the folder is unknown. */
  async unmergeProject(projectDir: string): Promise<Project[] | null> {
    await this.listSummaries();
    const before = await this.groups();
    const dir = this.dirLookup(before.projects).get(projectDir.toLowerCase());
    if (!dir) return null;
    const was = before.projects.find((p) => p.projectDirs.includes(dir))!;
    if (was.projectDirs.length === 1) return before.projects;
    const lastOf = new Map(before.projects.flatMap((p) => p.projectDirs.map((d) => [d, p.lastActivity ?? ""] as const)));
    await this.identities.update((s) => {
      const own = `dir:${dir}`.toLowerCase();
      for (const k of Object.keys(s.manual)) if (k.toLowerCase() === dir.toLowerCase()) delete s.manual[k];
      // Folders merged *into* this one follow the most recent of them instead.
      const pointers = Object.keys(s.manual).filter((k) => s.manual[k].toLowerCase() === own);
      if (pointers.length) {
        const head = pointers.sort((a, b) => (lastOf.get(b) ?? "").localeCompare(lastOf.get(a) ?? ""))[0];
        delete s.manual[head];
        for (const p of pointers) if (p !== head) s.manual[p] = `dir:${head}`;
      }
    });
    let after = await this.groups();
    if (after.projects.find((p) => p.projectDirs.includes(dir))!.projectDirs.length > 1) {
      await this.identities.update((s) => { s.manual[dir] = `dir:${dir}`; }); // same repo, but the user wants it apart
      after = await this.groups();
    }
    const mine = after.projects.find((p) => p.projectDirs.includes(dir))!;
    const rest = after.projects.find((p) => p.id !== mine.id && was.projectDirs.some((d) => p.projectDirs.includes(d)));
    if (rest) await this.identities.update((s) => { s.dismissed.push(pairKey(mine.id, rest.id)); });
    return this.listProjects();
  }

  /** Mark projects as "not the same" so they stop being suggested together. */
  async dismissSuggestion(projectIds: unknown): Promise<MergeSuggestion[]> {
    if (!Array.isArray(projectIds) || projectIds.length < 2 || projectIds.length > 50 || !projectIds.every((x) => typeof x === "string" && x && x.length <= 1000)) {
      throw new ProjectInputError("projectIds must be an array of 2+ project ids");
    }
    const ids = [...new Set(projectIds as string[])];
    await this.identities.update((s) => {
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) s.dismissed.push(pairKey(ids[i], ids[j]));
    });
    return this.projectSuggestions();
  }

  /** Lower-cased folder names a ?project= value selects. */
  private async dirsFor(project: string): Promise<Set<string>> {
    const { projects } = await this.groups();
    const p = projects.find((x) => x.id === project) ?? projects.find((x) => x.id.toLowerCase() === project.toLowerCase());
    if (p) return new Set(p.projectDirs.map((d) => d.toLowerCase()));
    return new Set([(project.startsWith("dir:") ? project.slice(4) : project).toLowerCase()]);
  }

  private dirLookup(projects: Project[]): Map<string, string> {
    return new Map(projects.flatMap((p) => p.projectDirs.map((d) => [d.toLowerCase(), d] as const)));
  }

  /** Group folders into projects from the sessions parsed so far (identities resolved once per folder). */
  private async groups(): Promise<{ projects: Project[]; ids: Map<string, DirIdentity> }> {
    const stats = this.dirStats();
    const ids = await this.identities.resolve(stats);
    return { projects: groupProjects(stats, ids, this.identities.manual), ids };
  }

  private dirStats(): DirStats[] {
    const map = new Map<string, DirStats & { cwdLast: Map<string, string> }>();
    const now = Date.now();
    for (const e of this.entries.values()) {
      const s = e.summary;
      if (!s) continue;
      let d = map.get(e.projectDir);
      if (!d) { d = { projectDir: e.projectDir, cwds: [], sessions: 0, lastActivity: null, isLive: false, cwdLast: new Map() }; map.set(e.projectDir, d); }
      d.sessions++;
      const last = s.endedAt ?? s.startedAt;
      if (last && (!d.lastActivity || last > d.lastActivity)) d.lastActivity = last;
      if (now - e.mtimeMs < LIVE_MS) d.isLive = true;
      if (s.cwd) {
        const prev = d.cwdLast.get(s.cwd);
        if (prev === undefined || (last ?? "") > prev) d.cwdLast.set(s.cwd, last ?? "");
      }
    }
    return [...map.values()].map(({ cwdLast, ...d }) => ({ ...d, cwds: [...cwdLast].sort((a, b) => b[1].localeCompare(a[1])).map(([path, l]) => ({ path, last: l })) }));
  }

  /** Bumped on every parse / add / remove; use it to key derived caches. */
  get dataVersion(): number { return this.version + this.identities.version; }

  /** Up-to-date parsed details (re-parses dirty entries first), optionally for one project (id or projectDir). */
  async allDetails(project?: string): Promise<SessionDetail[]> {
    await this.listSummaries(project);
    const dirs = project ? await this.dirsFor(project) : null;
    const out: SessionDetail[] = [];
    for (const e of this.entries.values()) {
      if (dirs && !dirs.has(e.projectDir.toLowerCase())) continue;
      if (e.detail) out.push(e.detail);
    }
    return out;
  }

  /** Weighted-token points for every LLM call across all sessions (incl. subagents). */
  async usagePoints(): Promise<UsagePoint[]> {
    await this.listSummaries(); // brings dirty entries up to date
    if (this.usageCache?.version === this.version) return this.usageCache.points;
    const points: UsagePoint[] = [];
    for (const e of this.entries.values()) {
      for (const c of e.detail?.llm ?? []) points.push({ t: Date.parse(c.timestamp), tokens: weighted(c.usage) });
    }
    this.usageCache = { version: this.version, points };
    return points;
  }

  private ensureParsed(e: Entry): Promise<void> {
    if (!e.dirty && e.parsedSig !== null) return Promise.resolve();
    let p = this.inflight.get(e.sessionId);
    if (!p) {
      p = this.parse(e).finally(() => this.inflight.delete(e.sessionId));
      this.inflight.set(e.sessionId, p);
    }
    return p;
  }

  private async parse(e: Entry): Promise<void> {
    const before = await this.signature(e.file, e.sessionId);
    if (!before) { this.entries.delete(e.sessionId); this.version++; return; }
    try {
      const detail = await parseSession(e.file, e.projectDir);
      e.detail = detail;
      e.summary = summarize(detail);
      e.parsedSig = before.sig;
      e.seenSig = before.sig;
      e.mtimeMs = before.mtimeMs;
      e.dirty = false;
      this.version++;
    } catch (err) {
      console.error(`[llm-dashboard] failed to parse ${e.file}: ${(err as Error).message}`);
      e.dirty = false; // don't retry until the file changes again
      e.parsedSig = before.sig;
      e.seenSig = before.sig;
    }
  }

  private async signature(file: string, sessionId: string): Promise<{ sig: string; mtimeMs: number } | null> {
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) return null;
    let sig = `${st.mtimeMs}:${st.size}`;
    let mtimeMs = st.mtimeMs;
    const subDir = join(file, "..", sessionId, "subagents");
    const names = await readdir(subDir).catch(() => [] as string[]);
    for (const n of names.sort()) {
      if (!n.endsWith(".jsonl") && !n.endsWith(".meta.json")) continue;
      const s = await stat(join(subDir, n)).catch(() => null);
      if (!s) continue;
      sig += `|${n}:${s.mtimeMs}:${s.size}`;
      if (s.mtimeMs > mtimeMs) mtimeMs = s.mtimeMs;
    }
    return { sig, mtimeMs };
  }
}
