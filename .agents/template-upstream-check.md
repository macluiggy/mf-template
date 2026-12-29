# Template update notice (upstream)

Every project derived from this template detects on its own whether its template has commits it
does not have yet, and the agent offers them to the developer. Nobody has to push template changes
to every project by hand: each team syncs its own when the agent says so.

## How it runs

One script, `scripts/check-template-upstream.js`, plus one adapter per agent that runs it when the
session opens. None of them fails or blocks the session; with nothing to report they add nothing to
the context.

| Agent | Adapter | How |
| --- | --- | --- |
| Claude Code | [`.claude/settings.json`](../.claude/settings.json) | `SessionStart` hook with `--hook` |
| Codex | [`.codex/hooks.json`](../.codex/hooks.json) | `SessionStart` hook with `--hook` (project marked as trusted) |
| Gemini CLI | [`.gemini/settings.json`](../.gemini/settings.json) | `SessionStart` hook with `--hook` (asks the first time it sees the hook); `context.fileName` loads `AGENTS.md`, which Gemini does not read by default |
| OpenCode (V2 plugin API) | [`.opencode/plugins/template-upstream.js`](../.opencode/plugins/template-upstream.js) | runs the check on load and adds the message to the system context |
| Any other (Cursor, Copilot, …) | `AGENTS.md` rule | the agent runs `node scripts/check-template-upstream.js` once before the first task |

`--hook` prints the `SessionStart` JSON that Claude Code, Codex and Gemini CLI read
(`hookSpecificOutput.additionalContext`), or `{}` when there is nothing to say, and always exits
`0`. The message the agent sees starts with `[template-upstream] código N` (the script output is in
Spanish, like the rest of the NEOCORE fleet). The Codex and Gemini hooks use the relative path
`scripts/…`: open the agent from the repo root.

The network query is cached `TEMPLATE_UPSTREAM_CHECK_TTL_HOURS` hours (default `24`) inside the
clone's `.git`; network errors are not cached and are retried on the next session.

## Which upstream it uses (hosting-agnostic)

The first one that applies wins:

1. `TEMPLATE_UPSTREAM_URL` (and optionally `TEMPLATE_UPSTREAM_BRANCH`), from the environment, `.env`
   or the committed `.env.example`.
2. `.template-sync` (projects created with `scripts/template-sync.js`): its remote and branch,
   compared against the recorded `sha`.
3. `TEMPLATE_PRESET=neocore` (same sources as 1): the NEOCORE fleet's front-template. In this
   template the preset also changes the build, so front forks do not declare it in `.env.example`:
   they uncomment `TEMPLATE_UPSTREAM_URL` there instead (option 1).
4. Nothing configured: code `3`, silently.

The default branch is `main`. A project that syncs with `git merge` is up to date when the tip of
that upstream branch is already an ancestor of its `HEAD`: no state file is needed. Inside the
template's own repo (its `origin` is the upstream) the check does nothing.

## What to do for each code

| Code | Meaning | What the agent does |
| --- | --- | --- |
| `0` | up to date (or the pending version was snoozed) | nothing; carries on with the task |
| `3` | no upstream configured | nothing; carries on with the task |
| `1` | the upstream has new commits | before the first task, once per session, summarise the `template/CHANGELOG.md` entries the message brings (or, without them, the commits) and ask whether to merge them now |
| `2` | the person has no access to the template repository (or their Git has no credentials) | ALWAYS tell the person, before their first task and without blocking it, that they have no access to the template repository and must ask its administrators for read access, then retry once granted (the next session checks again). Not cached |
| `4` | no network, VPN or timeout | one line saying the check will be retried next session; carry on |

If the developer accepts code `1`:

- **Project that syncs with `git merge` (NEOCORE forks, `TEMPLATE_UPSTREAM_URL`):** run
  `node scripts/merge-template-upstream.js` from the branch to update, with a clean working tree. It
  merges into a new `chore/sync-template-<sha>` branch (the base branch is untouched) and runs the
  gate (`TEMPLATE_SYNC_GATE`, default `bun run build && bun run test`; `--no-gate` skips it). Without
  conflicts the agent spends no tokens on the merge: it only reports the result. It never pushes.

  | Code | What happened | What the agent does |
  | --- | --- | --- |
  | `0` | merged and gate green (or already up to date) | offers push + MR to the base branch |
  | `1` | conflicts; the merge is left in progress | resolves ONLY the listed files (in the NEOCORE fleet with the [merge skill](skills/merge-fork-from-front-template/SKILL.md)), `git add`, `git commit --no-edit`, then runs the gate |
  | `2` / `4` | no access / no network | same as the check |
  | `5` | dirty tree, branch already exists, or a `template-sync.js` project | follows the message |
  | `6` | the gate failed (log path in the message) | fixes what the merge broke; no push |

  Never overwrite the fork's own domain or configuration (`.env.example` values, the
  `federation.config.mjs` name and exposes, the `angular.json` project, business modules); on a
  delicate conflict, pause and ask. No push or MR without the full gate green.
- **Project created from the template:** `node scripts/template-sync.js`
  ([projects from the template](projects-from-template.md)).

If they decline, run `node scripts/check-template-upstream.js --snooze`: that upstream version is
not announced again, the next one is.

## Template changelog

There are two changelogs so they never mix:

- `template/CHANGELOG.md`: the template's. It arrives with every sync and nobody edits it outside
  the template. The check (code `1`) and `merge-template-upstream.js` show the lines the template
  added since the project's copy, so the developer knows what they are about to merge before
  accepting, and can reuse them in the MR description.
- The root `CHANGELOG.md`: the project's. The template ships it empty (only `[Unreleased]`) and never
  touches it again, so it causes no sync conflicts; in the template repo it stays empty. Every
  project change adds its entry under `[Unreleased]` (screens, routes, exposed modules, environment
  variables, contracts others consume).

## For template maintainers

Every template change adds its entry under `[Unreleased]` in `template/CHANGELOG.md` in the same MR:
it is what projects read when deciding whether to merge.

Projects compare against the template's `main` branch: a change reaches the notices only once it is
promoted from `development` to `main`. The scripts are tested with `node:test`
(`bun run test:scripts`).
