import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSession } from "./index.ts";
import { hasFileRefsPrompt, isCorrectionPrompt, turnPromptText } from "./turns.ts";

test("isCorrectionPrompt flags pushback, not normal requests", () => {
  for (const p of [
    "no, use the other file", "Nope.", "That's not what I asked for", "revert that change", "undo it",
    "Actually, keep the old API", "why did you delete the tests?", "you didn't update the README",
    "still failing", "It still doesn't work", "doesn't work", "Instead of a modal use a page",
    "stop", "wrong file", "The build is still broken after your change", "Are you sure that is all of them?",
  ]) assert.ok(isCorrectionPrompt(p), p);
  for (const p of [
    "Add a dark mode toggle to the settings page", "now write tests for it", "Notes on the API design: ...",
    "Stopwatch component please", "nothing else, thanks", "Fix the bug in app.ts",
    "Implement a long feature description that mentions the word wrong somewhere far into a very long prompt " + "x".repeat(200),
  ]) assert.ok(!isCorrectionPrompt(p), p);
});

test("hasFileRefsPrompt detects paths, @mentions, file:line, file names", () => {
  for (const p of ["fix src/app.ts", "look at C:\\work\\x\\main.py", "see @web/src/App.tsx", "error at server.ts:42", "update README.md"])
    assert.ok(hasFileRefsPrompt(p), p);
  for (const p of ["make it faster", "use node.js and express", "see https://example.com/docs/page.html", "add a login page"])
    assert.ok(!hasFileRefsPrompt(p), p);
});

test("turnPromptText strips IDE wrappers and skips system traffic", () => {
  const ide = { type: "user", message: { content: [
    { type: "text", text: "<ide_opened_file>The user opened the file a.ts</ide_opened_file>" },
    { type: "text", text: "Is this right?" },
  ] } };
  assert.equal(turnPromptText(ide), "Is this right?");
  assert.equal(turnPromptText({ message: { content: "<task-notification>x</task-notification>" } }), null);
  assert.equal(turnPromptText({ message: { content: "[Request interrupted by user]" } }), null);
  assert.equal(turnPromptText({ isMeta: true, message: { content: "hello" } }), null);
  assert.equal(turnPromptText({ message: { content: [{ type: "tool_result", tool_use_id: "x", content: "y" }] } }), null);
  assert.match(turnPromptText({ message: { content: '<pasted_content id="1">log</pasted_content> fix this' } })!, /fix this/);
});

const L = (o: unknown) => JSON.stringify(o) + "\n";
const ts = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
const user = (s: number, content: unknown, extra: object = {}) =>
  L({ type: "user", uuid: `u${s}`, timestamp: ts(s), sessionId: "t", message: { role: "user", content }, ...extra });
const asst = (s: number, id: string, ctx: number, out: number, content: unknown[] = [], agentId?: string) =>
  L({
    type: "assistant", uuid: `a${s}`, timestamp: ts(s), sessionId: "t", ...(agentId ? { agentId, isSidechain: true } : {}),
    message: { id, model: "claude-test", role: "assistant", content, usage: { input_tokens: 0, cache_creation_input_tokens: 100, cache_read_input_tokens: ctx - 100, output_tokens: out } },
  });

test("parseSession builds turns from real prompts only", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ct-turns-"));
  try {
    const file = path.join(dir, "t.jsonl");
    await writeFile(file,
      user(0, "<local-command-caveat>x</local-command-caveat>", { isMeta: true }) +
      user(1, "Fix the crash in src/app.ts") +
      asst(2, "m1", 10_000, 50, [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/app.ts" } }]) +
      user(3, [{ type: "tool_result", tool_use_id: "t1", content: "code", is_error: true }]) +
      asst(5, "m2", 12_000, 70, [{ type: "text", text: "done" }]) +
      user(10, "no, that's the wrong function") +
      asst(11, "m3", 13_000, 30, [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "src/app.ts" } }]) +
      user(12, [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]) +
      asst(15, "m4", 14_000, 20, [{ type: "text", text: "fixed" }]) +
      user(16, "[Request interrupted by user]") +
      user(20, "<task-notification>bg done</task-notification>"),
    );
    const d = await parseSession(file, "p");
    assert.equal(d.turns.length, 2);
    const [a, b] = d.turns;
    assert.equal(a.index, 0);
    assert.equal(a.promptPreview, "Fix the crash in src/app.ts");
    assert.equal(a.promptChars, 27);
    assert.equal(a.hasFileRefs, true);
    assert.equal(a.isCorrection, false);
    assert.equal(a.llmCalls, 2);
    assert.equal(a.toolCalls, 1);
    assert.equal(a.errors, 1);
    assert.equal(a.weightedTokens, 100 + 50 + 100 + 70);
    assert.equal(a.totalTokens, 10_050 + 12_070);
    assert.equal(a.contextStart, 10_000);
    assert.equal(a.contextEnd, 12_000);
    assert.equal(a.durationMs, 4000); // prompt at 1s, last call at 5s
    assert.equal(b.isCorrection, true);
    assert.equal(b.hasFileRefs, false);
    assert.equal(b.llmCalls, 2);
    assert.equal(b.toolCalls, 1);
    assert.equal(b.errors, 0);
    assert.equal(b.contextEnd, 14_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fixture session has one turn with its subagent", async () => {
  const { fileURLToPath } = await import("node:url");
  const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "proj-a", "sess-1.jsonl");
  const d = await parseSession(MAIN, "proj-a");
  assert.equal(d.turns.length, 1);
  assert.equal(d.turns[0].promptPreview, "Fix the bug in app.ts");
  assert.equal(d.turns[0].llmCalls, d.llmCalls);
  assert.equal(d.turns[0].subagents, 1);
  assert.equal(d.turns[0].errors, 3);
});
