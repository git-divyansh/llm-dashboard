
# Project context: local observability viewer for coding agents

## Goal

Build an open-source tool that lets a developer see what a coding agent
(starting with Claude Code) did under the hood: LLM calls, tool calls,
subagents, token and cost use, and context growth.

## Differentiators (why this should exist)

1. Zero setup: one command, no Docker, no Grafana or Prometheus stack.
2. Explains why, not just what: flags retry loops, context bloat and the
   subagent or tool that used the most tokens, and suggests fixes.
3. Works on past sessions by reading local session logs, if feasible.
4. Later: support other agents (Codex, Gemini CLI) through OpenTelemetry.

## Hard constraints

- Adds zero tokens to the user's sessions. Hooks must stay silent (no stdout
  injected into the context) and make no LLM calls by default.
- Local-first: no cloud, no telemetry, no API keys.
- Works on Windows (WSL2), macOS and Linux.
- Open source, permissive license (MIT or Apache-2.0).

## What I believe (verify before relying on it)

- Claude Code has hooks (subagent start/stop, compaction, session end) and
  built-in OpenTelemetry export with nested subagent spans.
- Claude Code saves session transcripts locally. Check the format and location.
- Existing projects: disler/claude-code-hooks-multi-agent-observability,
  simple10/agents-observe, ColeMurray/claude-code-otel.

## About me

Developer comfortable with Next.js, TypeScript, FastAPI and Python. I have
limited depth in observability, so explain tradeoffs briefly.

## How to work with me

- Keep answers short and bullet-pointed.
- Don't write code yet. First:
  1. Check my beliefs above against the current docs and fix any that are wrong.
  2. Install and try agents-observe, then list what it lacks.
  3. Propose 2-3 tech stack options with tradeoffs and recommend one.
  4. Ask me up to 5 questions, then propose an MVP scope and milestones.
- Ask before installing packages, pushing code or making any destructive change.
