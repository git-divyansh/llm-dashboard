# Changelog

All notable changes to llm-dashboard are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-12-23

### Changed
- README: quick start at the top, install section before the comparison, privacy and credits sections, and links to the repo, issues and contributing guide.
- `package.json`: author, a clearer description and more keywords, so the npm page is easier to find and read.
- The environment variable for a custom sessions folder is now `LLM_DASHBOARD_PROJECTS_DIR`.

## [0.1.0] - 2026-12-23

First release.

### Added
- Dashboard for Claude Code sessions: tokens, tools, subagents, context growth and cache use, for past sessions and live ones.
- Ranked "What to change" list built from your own sessions.
- "Live now" strip showing what Claude is doing at this moment.
- Usage against 5-hour and weekly limits, with exact plan percentages through an optional status line command (`llm-dashboard setup-statusline`).
- Renamed or moved project folders are merged into one project, with merge suggestions.
- Tooltips for every metric, and a copy button on suggested fixes.
- One-command start: `npx llm-dashboard`.

[Unreleased]: https://github.com/git-divyansh/cc-trace/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/git-divyansh/cc-trace/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/git-divyansh/cc-trace/releases/tag/v0.1.0
