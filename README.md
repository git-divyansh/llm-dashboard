# cc-trace

**Open-source Claude Code observability, token usage tracker and session viewer. One command, no Docker, no Grafana, no hooks.**

A local viewer for Claude Code sessions. It shows tokens, tool calls, subagents and context growth, and explains why a session used so many tokens. It works on past sessions and on a session as it runs.

## Why it's different

Other Claude Code monitoring tools (agents-observe, claude-code-hooks-multi-agent-observability, claude-code-otel) share these gaps. cc-trace covers each of them:

- **One command, no stack.** The others need Docker, Bun or uv, or a Grafana, Prometheus and Loki stack, plus hooks or environment variables. cc-trace is a single Node app with nothing else to run.
- **Reads past sessions.** The others only see sessions that happened after you installed them. cc-trace reads the session logs Claude Code already saves, so your history is there from the first run.
- **Tracks your usage limits.** None of the others shows token use against the 5-hour or weekly window. cc-trace does.
- **Explains why tokens were spent.** The others show what happened. cc-trace ranks the most expensive subagents and tools, flags context bloat and retry loops, and suggests fixes.
- **Costs no tokens.** It uses no hooks and makes no LLM calls, so your sessions are unchanged. It is local-first, with no cloud, telemetry or API keys.
- **Tells you what to change.** A ranked list built from your own data: long sessions, idle-gap cache misses, model switches, expensive subagents, oversized tool results, vague prompts. Each item shows the evidence and the estimated tokens saved per week.

## Install and run

Requires **Node.js 22.6 or later** (`node -v` to check). Nothing else.

```bash
npx cc-trace
```

It finds your Claude Code sessions, prints a short summary and opens http://127.0.0.1:4317 in your browser. Press Ctrl+C to stop. Run it again while it's running and it opens the existing one instead of starting a second copy.

> Not published to npm yet. Until it is, run it from source: `npm install && npm run build && npm start`

cc-trace is an independent open-source tool. It is not made by or affiliated with Anthropic.

### Optional: install it once

```bash
npm install -g cc-trace
cc-trace
```

### First time you open it

1. The sidebar lists your projects. The one you started it in is selected.
2. **Overview** shows the "What to change" list first. Pick 7, 30 or 90 days at the top.
3. Click a session in the sidebar for its per-prompt costs, findings and timeline.
4. To see exactly how much of your plan limits you've used, run `cc-trace setup-statusline` and add the snippet it prints to `~/.claude/settings.json` (see [Accuracy](#accuracy)). Or click "Set limits" in the top bar and enter your own token limits.
5. Leave it open while you use Claude Code. Sessions marked "live" update as you work.

| Command | What it does |
|---|---|
| `cc-trace` | Start and open the browser |
| `cc-trace open` | Open the copy that's already running |
| `cc-trace --no-open --port 5000` | Start on another port without opening a browser |
| `cc-trace --projects-dir <dir>` | Read sessions from a specific folder |
| `cc-trace setup-statusline` | Print the status line snippet that captures exact plan usage (edits nothing) |
| `cc-trace --help` / `--version` | Help and examples / version |

Sessions are read from `$CLAUDE_TRACKER_PROJECTS_DIR`, else `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. On WSL it also checks the Windows side (`/mnt/c/Users/*/.claude/projects`).

Planned: start automatically at login (background service).

## Troubleshooting

- **"No Claude Code sessions found"**: use Claude Code once (it saves sessions to `~/.claude/projects`), or point `--projects-dir` at the right folder.
- **Windows and WSL**: run cc-trace on the same side as Claude Code. To read the other side: from WSL use `--projects-dir /mnt/c/Users/<you>/.claude/projects`; from Windows use `--projects-dir \\wsl.localhost\<distro>\home\<you>\.claude\projects`. If the browser doesn't open from WSL, open the printed URL yourself.
- **Port busy**: it tries the next 10 ports and prints the one it used. Or pass `--port <n>`.
- **"needs Node.js 22.6 or later"**: install the current LTS from nodejs.org (or `nvm install --lts`).

## Develop

```bash
npm install
npm run dev:server   # API on :4317 (runs the TypeScript directly)
npm run dev:web      # UI on :5173 (add ?mock=1 to use sample data without the server)
npm test
npm run build && npm start   # production build, same as the published package
```

See [docs/API.md](docs/API.md) for the API and module layout.

## Accuracy

- **Exact:** token counts per API call (input, output, cache read, cache write), per model, main thread plus subagents. They come from the usage Claude Code writes to its session logs, counted once per message. On a session where every API call is in the log, totals match Claude Code's own record (`cost-state`) to 0.0%.
- **A little low:** Claude Code also makes small background requests (for example Haiku calls and short calls that re-read the cached conversation) that it counts but doesn't write to the log. Expect cc-trace to show about 1-3% fewer tokens (input + cache write + output) and 5-30% fewer cache reads (more on very short sessions) than Claude Code's own total.
- **Estimates:** the 5-hour block and weekly token totals are cc-trace's own count against limits you type in. Anthropic doesn't publish how plan usage is weighted, so they won't match the plan percentage exactly.
- **Exact plan usage:** run `cc-trace setup-statusline` and add the printed snippet to `~/.claude/settings.json`. Claude Code then passes its own 5-hour and weekly percentages to cc-trace's status line command, and the viewer shows them. Status line output appears only in Claude Code's terminal UI: the docs say it "runs locally and does not consume API tokens", and nothing is added to the model's context. Claude Code sends these numbers only for claude.ai Pro, Max and Ultra plans, after the first reply in a session. They're marked stale after 10 minutes without an update, or once a window has reset. Already using a status line? Set `CC_TRACE_CHAIN` to its command and cc-trace runs it and prints its output.
- **Not in local logs:** chats on claude.ai and in Claude Desktop's chat count toward the same plan limits but leave no local logs, so cc-trace can't see them (the plan percentage above does include them). Claude Desktop's Code tab runs Claude Code and writes to `~/.claude/projects` (its log lines carry `"entrypoint":"claude-desktop"`), so it is included.

## Limitations

- The session log format is internal to Claude Code and may change between versions. The parser skips line types it doesn't recognize.
- Plan limits (the 5-hour and weekly percentages) aren't in the logs. Capture them with `cc-trace setup-statusline`, or enter your own token limits by hand.
- Reads one sessions folder at a time. If you use Claude Code on both Windows and WSL, the startup summary lists the other folder; run a second copy with `--projects-dir` and `--port` to see it.

License: MIT
