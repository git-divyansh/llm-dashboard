import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { chooseProjectsDir, countSessionFiles, defaultProjectsDir } from "./paths.ts";

const root = mkdtempSync(join(tmpdir(), "ct-paths-"));
after(() => rmSync(root, { recursive: true, force: true }));

function makeProjects(dir: string, sessions: number): string {
  const p = join(dir, "projects", "proj-a");
  mkdirSync(p, { recursive: true });
  for (let i = 0; i < sessions; i++) writeFileSync(join(p, `s${i}.jsonl`), "");
  return join(dir, "projects");
}

test("countSessionFiles counts transcripts and returns -1 for missing dirs", () => {
  const dir = makeProjects(join(root, "count"), 3);
  assert.equal(countSessionFiles(dir), 3);
  assert.equal(countSessionFiles(join(root, "missing")), -1);
});

test("explicit dir wins over env", () => {
  const c = chooseProjectsDir(join(root, "x"), { CLAUDE_TRACKER_PROJECTS_DIR: join(root, "y") });
  assert.equal(c.source, "--projects-dir");
  assert.equal(c.sessions, -1);
});

test("CLAUDE_CONFIG_DIR is used when it holds sessions", () => {
  const cfg = join(root, "cfg");
  const projects = makeProjects(cfg, 2);
  const c = chooseProjectsDir(undefined, { CLAUDE_CONFIG_DIR: cfg });
  assert.equal(c.dir, projects);
  assert.equal(c.source, "CLAUDE_CONFIG_DIR");
  assert.equal(c.sessions, 2);
  assert.equal(defaultProjectsDir({ CLAUDE_CONFIG_DIR: cfg }), join(cfg, "projects"));
});
