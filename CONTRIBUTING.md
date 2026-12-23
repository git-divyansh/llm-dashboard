# Contributing to llm-dashboard

Thanks for helping. llm-dashboard is a local viewer for Claude Code sessions. Bug reports, fixes, new analysis rules and docs are all welcome.

## Ground rules

These keep the tool trustworthy. Changes that break them won't be merged.

- **Zero tokens.** No hooks that print into the model's context, and no LLM calls by default.
- **Local only.** No cloud, no telemetry, no API keys, nothing sent off the machine.
- **Read-only.** llm-dashboard never edits Claude Code's logs or your Claude Code settings.
- **Works on Windows, macOS and Linux (including WSL).**
- **No new runtime dependencies** without discussing it in an issue first. The app runs on Node built-ins.

## Set up

Requires Node.js 22.6 or later.

```bash
git clone https://github.com/git-divyansh/cc-trace.git
cd cc-trace
npm install
npm run dev:server   # API on :4317, runs the TypeScript directly
npm run dev:web      # UI on :5173 (add ?mock=1 to use sample data without a server)
```

Before opening a pull request, run:

```bash
npm test             # unit and server tests
npm run typecheck    # server and web
npm run build        # builds dist/server and dist/web
```

## Where things live

| Path | What it does |
|---|---|
| `src/shared/types.ts` | Data contracts shared by the parser, server and UI. Change it carefully and keep it dependency-free. |
| `src/parser/` | Turns session logs (JSONL) into sessions, turns, tools, subagents and token counts. |
| `src/analysis/` | Per-session findings, cross-session insights and the "what to change" rules. |
| `src/server/` | CLI, HTTP API, file watcher, project identity and plan limits. |
| `web/` | The Vite + React UI. |
| `docs/API.md` | The HTTP API. |

## Things to know about the logs

- The log format is internal to Claude Code and changes between versions. **Skip unknown line types, never crash on them**, and tolerate a half-written last line.
- Don't use `readline` on log files. Real transcripts contain U+2028 characters inside JSON strings, and `readline` splits on them. Use `readJsonl` in `src/parser/`.
- One API response is split across several lines with the same `message.id`. Count its usage once.
- Our totals run a few percent under Claude Code's own `cost-state` records, because it counts background requests it doesn't log. That is expected.

## Adding an analysis rule

Rules live in `src/analysis/recommendations.ts` (cross-session) and `src/analysis/index.ts` (per-session).

- Fire only with enough evidence, and quote the user's own numbers in the text.
- Give one concrete action. Say what to do, not just what is wrong.
- Keep thresholds in the shared thresholds object, not scattered in the code.
- Add a test with a small fixture that triggers the rule, and one that shows it staying silent.
- Check the noise on a real log folder. A rule that fires for everyone is not useful.

## Pull requests

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Keep each pull request to one change.
3. Add or update tests for behaviour you change.
4. Use TypeScript that Node can strip: no `enum`, `namespace` or constructor parameter properties. Use `.ts` extensions in relative imports.
5. For UI changes, include a screenshot. Keep the plain, dense, tool-like look: no gradients, glass effects or emoji.
6. Update `README.md` or `docs/API.md` when behaviour or the API changes.

## Versions and releases

llm-dashboard uses [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

- **PATCH** (0.1.1): bug fixes, docs and wording. No behaviour change you'd notice.
- **MINOR** (0.2.0): new features or analysis rules that don't break anything.
- **MAJOR** (1.0.0): changes that break the command line, the HTTP API or saved settings. Before 1.0.0, minor versions may include breaking changes, and the changelog says so.

Every pull request that changes behaviour adds a line under **Unreleased** in `CHANGELOG.md`. npm never accepts the same version twice, so each release needs a new number.

To release (maintainers):

1. Move the Unreleased notes under a new version heading in `CHANGELOG.md`.
2. Run `npm version patch` (or `minor` or `major`). It updates `package.json` and creates a git tag.
3. Run `git push --follow-tags`.
4. Run `npm publish`. It cleans, builds and tests first.

## Reporting bugs

Include your OS, Node version (`node -v`), llm-dashboard version (`llm-dashboard --version`) and Claude Code version. **Don't paste session logs.** They contain your prompts and code. If a log line triggers the bug, redact it first or describe its shape.

## Security

Please don't open a public issue for a security problem, such as a way to make the local server expose files. Use GitHub's private "Report a vulnerability" option on the repository's Security tab.

## License

By contributing, you agree that your contributions are licensed under the MIT License.
