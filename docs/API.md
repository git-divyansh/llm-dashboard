# HTTP API (localhost only, default port 4317)

All JSON. Types live in `src/shared/types.ts`.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/projects` | `Project[]` sorted by lastActivity desc; renamed/moved folders of one repo are merged (see below) |
| GET | `/api/projects/suggestions` | `MergeSuggestion[]`: folders that look like one project after a rename; `projectIds[0]` = suggested target |
| PUT | `/api/projects/merge` | body `{ into: projectId, dirs: (projectDir \| projectId)[] }`, returns `Project[]` |
| DELETE | `/api/projects/merge/:projectDir` | split that folder out of its project (also dismisses the pair), returns `Project[]`; 404 if unknown |
| PUT | `/api/projects/dismiss` | body `{ projectIds: string[] }` (2+): never suggest these together, returns `MergeSuggestion[]` |
| GET | `/api/sessions?project=<projectId \| projectDir>` | `SessionSummary[]` sorted by startedAt desc (omit `project` = all) |
| GET | `/api/sessions/:id` | `SessionDetail` (404 if unknown) |
| GET | `/api/insights?project=<projectId \| projectDir>&days=<n>` | `Insights` (omit project = all; days default 30, 0 = all time) |
| GET | `/api/usage` | `UsageStatus` |
| PUT | `/api/limits` | body `Partial<LimitsConfig>`, returns `UsageStatus`; saved to `~/.llm-dashboard/config.json` |
| GET | `/api/events` | SSE stream of `LiveEvent` (JSON in `data:`) |
| GET | `/*` | static web UI from `dist/web` (SPA fallback to index.html) |

The first SSE message is always `hello`, with `defaultProject` = the `Project.id` containing the folder that matches the cwd where the CLI started (or null).

## Projects and renamed folders

Claude Code names `~/.claude/projects/<folder>` after the cwd, so renaming or moving a repo starts a new folder.
llm-dashboard groups folders into a `Project` (`src/server/identity.ts`):

1. Manual merges (`PUT /api/projects/merge`) win.
2. Same repo identity, read from disk without running git: `git:<origin url>` (host lower-cased; ssh/https/credentials/port/`.git` normalized away),
   else `git-root:<root commit sha>` (reflog's initial commit, or walking loose objects). A cwd below the repo root adds `#<subdir>`.
   Each folder's identity is saved in `~/.llm-dashboard/projects.json` while it exists, so it still matches after the folder is gone.
3. Otherwise one folder = one project (`id = "dir:<projectDir>"`).

`?project=` takes a `Project.id` (all its folders) or a raw projectDir (that folder only). Suggestions: same folder name
(case/`-`/`_` insensitive) with an old path that no longer exists = high; both exist = medium; pairs with different repo identities or dismissed are skipped.

## Module layout

- `src/shared/types.ts`: contracts
- `src/parser/`: JSONL to `SessionDetail` (pure; no fs watching). Entry: `parseSession(mainFile: string, projectDir: string): Promise<SessionDetail>`
- `src/analysis/`: `analyze(detail): Finding[]`. Priority: expensive, then context-bloat, then retry-loop.
- `src/server/`: CLI, http server, file watcher, cache, limits
- `web/`: Vite + React UI
