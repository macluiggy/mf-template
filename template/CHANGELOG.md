# Changelog

All notable changes to the front-template template are documented in this file. Projects
created or forked from it receive this file with every template sync and read it to see what
they are about to merge: do not edit it in a project. Each project keeps its own changes in its
root `CHANGELOG.md`.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `scripts/check-template-upstream.js` plus session-start adapters for Claude Code, Codex and
  Gemini CLI (`SessionStart` hooks) and OpenCode (plugin); other agents follow an `AGENTS.md`
  rule. Each session checks (cached 24 h) whether the template has new commits on `main` and
  the agent offers to merge them, showing the new entries of this changelog. Upstream resolved
  from `TEMPLATE_UPSTREAM_URL`, `.template-sync` or `TEMPLATE_PRESET=neocore`; exit codes
  separate missing access from missing network. NEOCORE forks uncomment `TEMPLATE_UPSTREAM_URL`
  in their `.env.example` to enable it.
- `scripts/merge-template-upstream.js`: merges the template's `main` into a new
  `chore/sync-template-<sha>` branch and runs the gate (`TEMPLATE_SYNC_GATE`, default
  `bun run build && bun run test`); agents only step in when it reports conflicts. Never pushes.
- `main` branch: projects compare against it; changes are promoted to it from `development`.
- Two changelogs: this one for the template, and an empty root `CHANGELOG.md` that belongs to
  each project. `AGENTS.md` rule: agents add the changelog entry of every change without being
  asked.
- Gemini CLI loads `AGENTS.md` as context (`context.fileName` in `.gemini/settings.json`).
