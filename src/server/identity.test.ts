import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deflateSync } from "node:zlib";
import type { Insights, LiveEvent, MergeSuggestion, Project, ProjectIdentityStore, SessionSummary } from "../shared/types.ts";
import {
  groupProjects, normalizeRemoteUrl, parseGitConfigRemotes, probeCwd, suggestMerges, toLocalPath,
  type DirIdentity, type DirStats,
} from "./identity.ts";
import { encodeProjectDir } from "./paths.ts";
import { startServer, type RunningServer } from "./server.ts";

let root: string;
before(async () => { root = await mkdtemp(join(tmpdir(), "ct-id-")); });
after(async () => { await rm(root, { recursive: true, force: true }); });

async function fakeRepo(dir: string, config: string): Promise<void> {
  await mkdir(join(dir, ".git", "objects"), { recursive: true });
  await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(dir, ".git", "config"), config);
}

async function looseCommit(gitDir: string, body: string): Promise<string> {
  const raw = Buffer.concat([Buffer.from(`commit ${Buffer.byteLength(body)}\0`), Buffer.from(body)]);
  const sha = createHash("sha1").update(raw).digest("hex");
  await mkdir(join(gitDir, "objects", sha.slice(0, 2)), { recursive: true });
  await writeFile(join(gitDir, "objects", sha.slice(0, 2), sha.slice(2)), deflateSync(raw));
  return sha;
}

const SIG = "author A <a@x> 0 +0000\ncommitter A <a@x> 0 +0000\n";

test("normalizeRemoteUrl: ssh, https, scp forms are equal; local paths ignored", () => {
  const want = "github.com/Me/App";
  for (const u of [
    "https://github.com/Me/App.git", "https://user:tok@GitHub.com/Me/App/", "http://github.com/Me/App",
    "git@github.com:Me/App.git", "ssh://git@github.com:22/Me/App.git", "git://github.com/Me/App", "github.com:Me/App",
  ]) assert.equal(normalizeRemoteUrl(u), want, u);
  for (const u of ["../app.git", "/srv/git/app.git", "C:\\repos\\app", "file:///srv/app.git", "", "noslash"]) assert.equal(normalizeRemoteUrl(u), null, u);
});

test("parseGitConfigRemotes reads quoted names, comments, first url", () => {
  const r = parseGitConfigRemotes(`[core]\n\tbare = false\n[remote "up \\"x\\""]\n\turl = git@h:o/u.git ; c\n[remote "origin"]\n\turl = "https://h/o/r.git"\n\turl = https://h/o/second\n`);
  assert.deepEqual(r, [{ name: 'up "x"', url: "git@h:o/u.git" }, { name: "origin", url: "https://h/o/r.git" }]);
});

test("toLocalPath maps between Windows and WSL paths", () => {
  assert.equal(toLocalPath("C:\\work\\app", "linux", true), "/mnt/c/work/app");
  assert.equal(toLocalPath("C:\\work\\app", "darwin", false), null);
  assert.equal(toLocalPath("/mnt/d/x/y", "win32"), "D:\\x\\y");
  assert.equal(toLocalPath("/home/u/app", "win32"), null);
  assert.equal(toLocalPath("/home/u/app", "linux", false), "/home/u/app");
});

test("probeCwd: origin remote, subfolder key, worktree .git file, missing and non-git folders", async () => {
  const repo = join(root, "probe", "app");
  await fakeRepo(repo, `[remote "upstream"]\n\turl = https://github.com/other/app\n[remote "origin"]\n\turl = git@github.com:me/app.git\n`);
  assert.deepEqual((await probeCwd(repo)).identity, { key: "git:github.com/me/app", source: "git-remote" });
  await mkdir(join(repo, "packages", "Web"), { recursive: true });
  assert.equal((await probeCwd(join(repo, "packages", "Web"))).identity?.key, "git:github.com/me/app#packages/web");

  const wt = join(root, "probe", "app-wt");
  await mkdir(join(repo, ".git", "worktrees", "wt"), { recursive: true });
  await writeFile(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
  await mkdir(wt, { recursive: true });
  await writeFile(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
  assert.equal((await probeCwd(wt)).identity?.key, "git:github.com/me/app");

  assert.equal((await probeCwd(join(root, "probe", "nope"))).state, "missing");
  await mkdir(join(root, "plain"), { recursive: true });
  assert.deepEqual(await probeCwd(join(root, "plain")), { state: "exists", gitRoot: null, identity: null });
});

test("probeCwd: no remote -> root commit from loose objects, then from reflog", async () => {
  const repo = join(root, "probe", "local");
  await fakeRepo(repo, "[core]\n\tbare = false\n");
  const g = join(repo, ".git");
  const rootSha = await looseCommit(g, `tree ${"0".repeat(40)}\n${SIG}\nroot\n`);
  const child = await looseCommit(g, `tree ${"0".repeat(40)}\nparent ${rootSha}\n${SIG}\nchild\n`);
  await mkdir(join(g, "refs", "heads"), { recursive: true });
  await writeFile(join(g, "refs", "heads", "main"), child + "\n");
  assert.deepEqual((await probeCwd(repo)).identity, { key: `git-root:${rootSha}`, source: "git-root-commit" });

  // Objects packed away: the reflog's initial commit still identifies it.
  await rm(join(g, "objects"), { recursive: true });
  const other = "a".repeat(40);
  assert.equal((await probeCwd(repo)).identity, null);
  await mkdir(join(g, "logs"), { recursive: true });
  await writeFile(join(g, "logs", "HEAD"), `${"0".repeat(40)} ${other} A <a@x> 0 +0000\tcommit (initial): init\n`);
  assert.equal((await probeCwd(repo)).identity?.key, `git-root:${other}`);
});

// ---------- pure grouping / suggestions ----------

const ds = (projectDir: string, cwd: string, last: string): DirStats => ({ projectDir, cwds: [{ path: cwd, last }], sessions: 1, lastActivity: last, isLive: false });
const idOf = (key: string | null, state: DirIdentity["state"] = "exists"): DirIdentity =>
  ({ key, source: key?.startsWith("git:") ? "git-remote" : key ? "git-root-commit" : null, state, remembered: false });

test("groupProjects: manual > identity > single; names; dir: targets follow their group", () => {
  const dirs = [ds("a", "/w/app", "2026-01-03"), ds("b", "/old/app", "2026-01-01"), ds("c", "/x/tool", "2026-01-02"), ds("d", "/y/misc", "2026-01-04")];
  const ids = new Map([["a", idOf("git:github.com/me/app")], ["b", idOf("git:github.com/me/app", "missing")], ["c", idOf(null)], ["d", idOf(null)]]);
  let ps = groupProjects(dirs, ids, {});
  const app = ps.find((p) => p.id === "git:github.com/me/app")!;
  assert.deepEqual([app.projectDirs, app.projectDir, app.name, app.mergedBy, app.sessions], [["a", "b"], "a", "app", "git-remote", 2]);
  assert.equal(ps.find((p) => p.id === "dir:c")!.mergedBy, "single");

  ps = groupProjects(dirs, ids, { c: "dir:b", b: "dir:b" }); // c -> b's folder, b explicitly standalone
  assert.deepEqual(ps.find((p) => p.id === "dir:b")!.projectDirs, ["c", "b"]);
  assert.equal(ps.find((p) => p.id === "dir:b")!.mergedBy, "manual");
  assert.deepEqual(ps.find((p) => p.id === "git:github.com/me/app")!.projectDirs, ["a"]);

  ps = groupProjects(dirs, ids, { d: "dir:a" }); // d joins a's git group
  assert.deepEqual(ps.find((p) => p.id === "git:github.com/me/app")!.projectDirs, ["d", "a", "b"]);

  ps = groupProjects(dirs, ids, { c: "dir:d", d: "dir:c" }); // cycle -> one group
  assert.equal(ps.filter((p) => p.projectDirs.includes("c") || p.projectDirs.includes("d")).length, 1);
});

test("suggestMerges: high when old path gone, medium when both exist, skips different repos and dismissed", () => {
  const dirs = [ds("new", "/w/Tool_Box", "2026-01-05"), ds("old", "/o/tool-box", "2026-01-01"),
    ds("s1", "/p/shared", "2026-01-03"), ds("s2", "/q/Shared", "2026-01-02"),
    ds("r1", "/p/api", "2026-01-03"), ds("r2", "/q/api", "2026-01-02")];
  const ids = new Map([["new", idOf(null)], ["old", idOf(null, "missing")], ["s1", idOf(null)], ["s2", idOf(null)],
    ["r1", idOf("git:h/a/api")], ["r2", idOf("git:h/b/api")]]);
  const ps = groupProjects(dirs, ids, {});
  const s = suggestMerges(ps, ids, new Set());
  assert.deepEqual(s.map((x) => [x.projectIds, x.confidence]), [[["dir:new", "dir:old"], "high"], [["dir:s1", "dir:s2"], "medium"]]);
  assert.match(s[0].reason, /\/o\/tool-box no longer exists/);
  assert.equal(suggestMerges(ps, ids, new Set(["dir:s1|dir:s2"])).length, 1);
});

// ---------- end to end: rename a repo folder between two server runs ----------

const SID = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
async function session(projects: string, cwd: string, n: number, agoMs: number): Promise<string> {
  const dir = encodeProjectDir(cwd);
  const ts = (d: number) => new Date(Date.now() - agoMs - d).toISOString();
  const base = { sessionId: SID(n), cwd, version: "2.0.0" };
  await mkdir(join(projects, dir), { recursive: true });
  await writeFile(join(projects, dir, `${SID(n)}.jsonl`),
    JSON.stringify({ ...base, type: "user", uuid: `u${n}`, timestamp: ts(2000), message: { role: "user", content: `prompt ${n}` } }) + "\n" +
    JSON.stringify({ ...base, type: "assistant", uuid: `a${n}`, timestamp: ts(1000), message: { id: `m${n}`, model: "claude-test", role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } }) + "\n");
  return dir;
}

async function firstEvent(url: string): Promise<LiveEvent> {
  return new Promise((ok, fail) => {
    const req = get(url + "/api/events", (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        buf += c;
        const m = /data: (.+)\n\n/.exec(buf);
        if (m) { req.destroy(); ok(JSON.parse(m[1]) as LiveEvent); }
      });
    });
    req.on("error", (e) => { if (!(e as NodeJS.ErrnoException).code?.includes("RESET")) fail(e); });
  });
}

test("renamed git repo keeps one project; suggestions, merge, unmerge, dismiss over HTTP", async () => {
  const projects = join(root, "e2e", "projects");
  const cfg = join(root, "e2e", "cfg");
  const oldPath = join(root, "e2e", "work", "old-name");
  const newPath = join(root, "e2e", "work", "new-name");
  await fakeRepo(oldPath, `[remote "origin"]\n\turl = https://github.com/me/app.git\n`);
  const oldDir = await session(projects, oldPath, 1, 3_600_000);
  const start = (defaultProject: string | null) => startServer({ projectsDir: projects, port: 0, defaultProject, configDir: cfg, webRoot: join(root, "no-web") });

  let app: RunningServer = await start(null);
  try {
    const ps = (await (await fetch(app.url + "/api/projects")).json()) as Project[];
    assert.deepEqual(ps.map((p) => [p.id, p.name, p.mergedBy]), [["git:github.com/me/app", "old-name", "single"]]);
  } finally { await app.close(); }
  const saved = JSON.parse(await readFile(join(cfg, "projects.json"), "utf8")) as ProjectIdentityStore;
  assert.equal(saved.identities[oldDir].key, "git:github.com/me/app");

  // User renames the folder and keeps working; Claude Code starts a new projects/ folder.
  await rename(oldPath, newPath);
  const newDir = await session(projects, newPath, 2, 60_000);
  // Plus two non-git folders that look like a rename (old one gone), and two unrelated "shared" folders.
  await mkdir(join(root, "e2e", "b", "Tool_Box"), { recursive: true });
  const toolOld = await session(projects, join(root, "e2e", "a", "tool-box"), 3, 7_200_000);
  const toolNew = await session(projects, join(root, "e2e", "b", "Tool_Box"), 4, 120_000);
  await mkdir(join(root, "e2e", "p", "shared"), { recursive: true });
  await mkdir(join(root, "e2e", "q", "shared"), { recursive: true });
  await session(projects, join(root, "e2e", "p", "shared"), 5, 200_000);
  await session(projects, join(root, "e2e", "q", "shared"), 6, 300_000);

  app = await start(newDir);
  const get_ = async <T>(p: string) => (await (await fetch(app.url + p)).json()) as T;
  const send = (method: string, p: string, body?: unknown) =>
    fetch(app.url + p, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
  try {
    const ps = await get_<Project[]>("/api/projects");
    const repo = ps.find((p) => p.id === "git:github.com/me/app")!;
    assert.deepEqual([repo.projectDirs, repo.projectDir, repo.sessions, repo.mergedBy, repo.cwd], [[newDir, oldDir], newDir, 2, "git-remote", newPath]);
    assert.equal((await firstEvent(app.url) as Extract<LiveEvent, { type: "hello" }>).defaultProject, repo.id);

    const enc = encodeURIComponent(repo.id);
    assert.equal((await get_<SessionSummary[]>(`/api/sessions?project=${enc}`)).length, 2);
    assert.equal((await get_<SessionSummary[]>(`/api/sessions?project=${oldDir}`)).length, 1); // raw folder still works
    const ins = await get_<Insights>(`/api/insights?project=${enc}&days=0`);
    assert.deepEqual([ins.scope.project, ins.scope.sessions], [repo.id, 2]);

    let sug = await get_<MergeSuggestion[]>("/api/projects/suggestions");
    assert.deepEqual(sug.map((s) => [s.projectIds, s.confidence]), [[[`dir:${toolNew}`, `dir:${toolOld}`], "high"], [sug[1].projectIds, "medium"]]);

    // Dismiss the medium one, merge the high one.
    assert.equal((await (await send("PUT", "/api/projects/dismiss", { projectIds: sug[1].projectIds })).json() as MergeSuggestion[]).length, 1);
    const merged = (await (await send("PUT", "/api/projects/merge", { into: `dir:${toolNew}`, dirs: [`dir:${toolOld}`] })).json()) as Project[];
    const tool = merged.find((p) => p.id === `dir:${toolNew}`)!;
    assert.deepEqual([tool.projectDirs, tool.mergedBy, tool.name], [[toolNew, toolOld], "manual", "Tool_Box"]);
    assert.deepEqual(await get_<MergeSuggestion[]>("/api/projects/suggestions"), []);
    assert.equal((await get_<SessionSummary[]>(`/api/sessions?project=${encodeURIComponent(tool.id)}`)).length, 2);

    // Unmerge: both stand alone again and the pair isn't suggested again.
    const split = (await (await send("DELETE", `/api/projects/merge/${toolOld}`)).json()) as Project[];
    assert.ok(split.some((p) => p.id === `dir:${toolOld}`) && split.some((p) => p.id === `dir:${toolNew}`));
    assert.deepEqual(await get_<MergeSuggestion[]>("/api/projects/suggestions"), []);

    // Unmerge an auto-merged git folder: stays apart via a manual override.
    const split2 = (await (await send("DELETE", `/api/projects/merge/${oldDir}`)).json()) as Project[];
    assert.deepEqual(split2.find((p) => p.id === repo.id)!.projectDirs, [newDir]);
    assert.ok(split2.some((p) => p.id === `dir:${oldDir}`));
    const back = (await (await send("PUT", "/api/projects/merge", { into: repo.id, dirs: [oldDir] })).json()) as Project[];
    assert.deepEqual(back.find((p) => p.id === repo.id)!.projectDirs, [newDir, oldDir]);

    assert.equal((await send("PUT", "/api/projects/merge", { into: "git:nope", dirs: [oldDir] })).status, 400);
    assert.equal((await send("PUT", "/api/projects/merge", { into: repo.id, dirs: ["missing-dir"] })).status, 400);
    assert.equal((await fetch(app.url + "/api/projects/merge", { method: "PUT", body: "{" })).status, 400);
    assert.equal((await send("PUT", "/api/projects/dismiss", { projectIds: ["one"] })).status, 400);
    assert.equal((await send("DELETE", "/api/projects/merge/missing-dir")).status, 404);
    assert.equal((await send("GET", "/api/projects/merge")).status, 405);

    const file = JSON.parse(await readFile(join(cfg, "projects.json"), "utf8")) as ProjectIdentityStore;
    assert.equal(file.identities[oldDir].key, repo.id); // remembered although the folder is gone
    assert.ok(file.dismissed.length >= 2);
  } finally { await app.close(); }
});
