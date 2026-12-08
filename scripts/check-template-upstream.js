#!/usr/bin/env node
/**
 * Tells whether the template this project comes from (its "upstream") has
 * commits the project does not have yet. Coding agents run it once per session
 * and offer the developer to sync, so nobody has to push template changes to
 * every project by hand. Session-start adapters: .claude/settings.json,
 * .codex/hooks.json, .gemini/settings.json (all use --hook) and
 * .opencode/plugins/template-upstream.js; any other agent follows the AGENTS.md
 * rule and runs it once itself.
 *
 * Upstream resolution, hosting-agnostic (first match wins):
 *   1. TEMPLATE_UPSTREAM_URL (+ optional TEMPLATE_UPSTREAM_BRANCH), from the
 *      environment, the project's .env or its committed .env.example.
 *   2. .template-sync (projects created with scripts/template-sync.js): its
 *      remote and branch, compared against its recorded sha.
 *   3. TEMPLATE_PRESET=neocore (same sources as 1): the NEOCORE front-template
 *      (NEOCORE_UPSTREAM_URL).
 *   4. Nothing configured: exit 3, silently.
 * The branch defaults to `main`.
 *
 * Projects that sync with `git merge` (NEOCORE forks) are up to date when the
 * upstream branch tip is an ancestor of HEAD; no state file is needed.
 *
 * Usage (from the project root):
 *   node scripts/check-template-upstream.js [--ttl-hours <n>]
 *   node scripts/check-template-upstream.js --hook     # always exits 0; prints SessionStart hook JSON
 *   node scripts/check-template-upstream.js --snooze   # stop warning about the current upstream tip
 *
 * Exit codes: 0 up to date (or this repo IS the upstream, or the pending tip
 * was snoozed) · 1 upstream has new commits · 2 no read access to the upstream
 * · 3 no upstream configured · 4 network/VPN error or timeout.
 *
 * The result of the network check is cached for TEMPLATE_UPSTREAM_CHECK_TTL_HOURS
 * (default 24) in the clone's .git directory; network errors are never cached.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const NEOCORE_UPSTREAM_URL =
  'https://gitads.aseguradoradelsur.com/neocore/core/front-template.git';
const DEFAULT_BRANCH = 'main';
const DEFAULT_TTL_HOURS = 24;
const MS_PER_HOUR = 3_600_000;
const LS_REMOTE_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 60_000;
const MAX_LISTED_COMMITS = 15;
const CACHE_FILE = 'template-upstream-check.json';
const SNOOZE_FILE = 'template-upstream-snooze';
const LOCAL_REF_PREFIX = 'refs/template-upstream/';
const CHANGELOG_FILE = 'template/CHANGELOG.md';
// Where the template changelog lived before it moved to template/.
const LEGACY_CHANGELOG_FILE = 'CHANGELOG.md';
// git's well-known empty tree, to list a whole file as added.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const CHANGELOG_LIMIT = 25;
const LOG_PREFIX = '[template-upstream]';

const EXIT = {
  NO_ACCESS: 2,
  NOT_CONFIGURED: 3,
  PENDING: 1,
  UNREACHABLE: 4,
  UP_TO_DATE: 0,
};

const NO_ACCESS_PATTERN =
  /authentication failed|access denied|permission denied|repository not found|could not read username|terminal prompts disabled|does not appear to be a git repository|returned error: (401|403|404)|\b(401|403|404)\b/i;

/** Exit code for a failed git network call: 2 = access, 4 = network/other. */
function classifyGitError(stderr) {
  return NO_ACCESS_PATTERN.test(stderr ?? '')
    ? EXIT.NO_ACCESS
    : EXIT.UNREACHABLE;
}

/**
 * Picks the upstream to compare against. Pure: receives the merged
 * environment and the parsed .template-sync (with its remote already
 * resolved to a URL).
 */
function resolveUpstream({ env, templateSync = null }) {
  const branchOverride = env.TEMPLATE_UPSTREAM_BRANCH;
  if (env.TEMPLATE_UPSTREAM_URL) {
    return {
      branch: branchOverride || DEFAULT_BRANCH,
      flow: 'merge',
      source: 'env',
      url: env.TEMPLATE_UPSTREAM_URL,
    };
  }
  if (templateSync?.remoteUrl) {
    return {
      branch: branchOverride || templateSync.branch || DEFAULT_BRANCH,
      flow: 'snapshot',
      sha: templateSync.sha,
      source: 'template-sync',
      url: templateSync.remoteUrl,
    };
  }
  if (env.TEMPLATE_PRESET === 'neocore') {
    return {
      branch: branchOverride || DEFAULT_BRANCH,
      flow: 'merge',
      source: 'preset:neocore',
      url: NEOCORE_UPSTREAM_URL,
    };
  }
  return null;
}

function parseEnvFile(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/,
    );
    if (!match) continue;
    let value = match[2].trim();
    const quoted = value.match(/^(['"])(.*)\1$/);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, '');
    values[match[1]] = value;
  }
  return values;
}

function readEnvFile(file) {
  return fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, 'utf8')) : {};
}

function git(args, { cwd, timeout } = {}) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      // Never wait for a password or a host-key prompt: fail instead.
      GCM_INTERACTIVE: 'never',
      GIT_SSH_COMMAND:
        process.env.GIT_SSH_COMMAND ||
        'ssh -o BatchMode=yes -o ConnectTimeout=8',
      GIT_TERMINAL_PROMPT: '0',
      // English git messages, so classifyGitError works whatever the locale.
      LANG: 'C',
      LC_ALL: 'C',
    },
    timeout,
  });
}

function gitOut(args, cwd) {
  const result = git(args, { cwd });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Comparable form of a remote URL or local path. */
function normalizeUrl(url, cwd) {
  if (!url) return '';
  let value = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[^/]+@[^/]+:/.test(value)) {
    return path
      .resolve(cwd, value)
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
  }
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  value = value.replace(/^[^@/]+@/, '');
  value = value.replace(/^([^/:]+):(?!\d+\/)/, '$1/');
  value = value.replace(/^([^/:]+):\d+\//, '$1/');
  return value
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .toLowerCase();
}

/** URL with any user:password@ removed, for messages. */
function redact(url) {
  return url.replace(/\/\/[^/@]+@/, '//');
}

function readTemplateSync(root) {
  const file = path.join(root, '.template-sync');
  if (!fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state.remote || !state.sha) return null;
    const remoteUrl = gitOut(['remote', 'get-url', state.remote], root);
    return remoteUrl ? { ...state, remoteUrl } : null;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const args = { hook: false, snooze: false, ttlHours: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--hook') args.hook = true;
    else if (argv[i] === '--snooze') args.snooze = true;
    else if (argv[i] === '--ttl-hours') {
      args.ttlHours = Number(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function ttlMs(args, env) {
  const fromArgs = Number.isFinite(args.ttlHours) ? args.ttlHours : undefined;
  const fromEnv = Number(env.TEMPLATE_UPSTREAM_CHECK_TTL_HOURS);
  const hours =
    fromArgs ??
    (Number.isFinite(fromEnv) && env.TEMPLATE_UPSTREAM_CHECK_TTL_HOURS !== ''
      ? fromEnv
      : DEFAULT_TTL_HOURS);
  return Math.max(0, hours) * MS_PER_HOUR;
}

/** The most telling line of a git error (the `fatal:`/`remote:` one). */
function firstErrorLine(stderr) {
  const lines = stderr
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.find((line) => /^(fatal|remote|error):/i.test(line)) ?? lines[0] ?? ''
  );
}

/** Tip sha of the upstream branch, from the cache or `git ls-remote`. */
/** Epoch milliseconds: Temporal when the runtime has it (Node 26+), else the performance clock. */
function nowMs() {
  return (
    globalThis.Temporal?.Now.instant().epochMilliseconds ??
    Math.round(performance.timeOrigin + performance.now())
  );
}

function upstreamTip({ upstream, cacheFile, ttl, root }) {
  const cached = readJson(cacheFile);
  if (
    cached &&
    cached.url === upstream.url &&
    cached.branch === upstream.branch &&
    nowMs() - cached.checkedAt < ttl
  ) {
    return { sha: cached.remoteSha };
  }
  const result = git(
    ['ls-remote', upstream.url, `refs/heads/${upstream.branch}`],
    { cwd: root, timeout: LS_REMOTE_TIMEOUT_MS },
  );
  if (result.error || result.status !== 0) {
    return {
      code: result.error ? EXIT.UNREACHABLE : classifyGitError(result.stderr),
      detail: firstErrorLine(result.stderr || result.error?.message || ''),
    };
  }
  const sha = result.stdout.trim().split(/\s+/)[0];
  if (!sha) {
    return {
      code: EXIT.NO_ACCESS,
      detail: `branch "${upstream.branch}" not found`,
    };
  }
  fs.writeFileSync(
    cacheFile,
    `${JSON.stringify({ branch: upstream.branch, checkedAt: nowMs(), remoteSha: sha, url: upstream.url })}\n`,
  );
  return { sha };
}

function hasCommit(sha, root) {
  return git(['cat-file', '-e', `${sha}^{commit}`], { cwd: root }).status === 0;
}

function isPending({ upstream, tip, root }) {
  if (upstream.flow === 'snapshot') return tip !== upstream.sha;
  if (!hasCommit(tip, root)) return true;
  return (
    git(['merge-base', '--is-ancestor', tip, 'HEAD'], { cwd: root }).status !==
    0
  );
}

/** Up to MAX_LISTED_COMMITS one-line commits the project is missing. */
function pendingCommits({ upstream, tip, root }) {
  if (!hasCommit(tip, root)) {
    const ref = `${LOCAL_REF_PREFIX}${upstream.branch}`;
    git(
      [
        'fetch',
        '--quiet',
        '--no-tags',
        upstream.url,
        `+refs/heads/${upstream.branch}:${ref}`,
      ],
      { cwd: root, timeout: FETCH_TIMEOUT_MS },
    );
  }
  if (!hasCommit(tip, root)) return { lines: [], total: null };
  const base = upstream.flow === 'snapshot' ? upstream.sha : 'HEAD';
  const range = hasCommit(base, root) ? `${base}..${tip}` : tip;
  const total = Number(gitOut(['rev-list', '--count', range], root));
  const log = gitOut(
    [
      'log',
      '--oneline',
      '--no-decorate',
      '-n',
      String(MAX_LISTED_COMMITS),
      range,
    ],
    root,
  );
  return {
    lines: log ? log.split('\n') : [],
    total: Number.isFinite(total) ? total : null,
  };
}

function report(code, text) {
  return { code, text: `${LOG_PREFIX} código ${code}: ${text}` };
}

/**
 * Merged environment and resolved upstream of the project at `root`. Shared
 * with scripts/merge-template-upstream.js so both always agree on the upstream.
 */
function loadProjectUpstream(root) {
  // The environment wins over .env, which wins over the committed
  // .env.example (where a project declares its TEMPLATE_PRESET).
  const env = {
    ...readEnvFile(path.join(root, '.env.example')),
    ...readEnvFile(path.join(root, '.env')),
    ...process.env,
  };
  return {
    env,
    upstream: resolveUpstream({ env, templateSync: readTemplateSync(root) }),
  };
}

function check(args) {
  const root = gitOut(['rev-parse', '--show-toplevel'], process.cwd());
  if (!root) return { code: EXIT.NOT_CONFIGURED, text: '' };
  const { env, upstream } = loadProjectUpstream(root);
  if (!upstream) return { code: EXIT.NOT_CONFIGURED, text: '' };

  const origin = gitOut(['remote', 'get-url', 'origin'], root);
  if (
    origin &&
    normalizeUrl(origin, root) === normalizeUrl(upstream.url, root)
  ) {
    return { code: EXIT.UP_TO_DATE, text: '' };
  }

  const gitDir = path.resolve(
    root,
    gitOut(['rev-parse', '--git-common-dir'], root),
  );
  const where = `${redact(upstream.url)} (${upstream.branch})`;
  const tip = upstreamTip({
    cacheFile: path.join(gitDir, CACHE_FILE),
    root,
    ttl: ttlMs(args, env),
    upstream,
  });
  if (tip.code === EXIT.NO_ACCESS) {
    return report(
      EXIT.NO_ACCESS,
      `no tienes acceso al repositorio del template base ${where} (o tu Git no tiene credenciales para leerlo; detalle: ${tip.detail}). DILE al desarrollador, antes de su primera tarea y sin bloquearlo: "No tienes acceso al repositorio del template base (${where}), así que no pude revisar si hay actualizaciones. Por favor comunícate con el/los administrador(es) de ese repositorio para que te den acceso de lectura, y vuelve a intentarlo cuando te lo concedan (se revisa solo al abrir la próxima sesión)." Luego sigue con la tarea.`,
    );
  }
  if (tip.code === EXIT.UNREACHABLE) {
    return report(
      EXIT.UNREACHABLE,
      `no se pudo revisar el template base ${where}: sin red, VPN o timeout (${tip.detail}). Se reintenta en la próxima sesión.`,
    );
  }

  const snoozeFile = path.join(gitDir, SNOOZE_FILE);
  if (args.snooze) {
    fs.writeFileSync(snoozeFile, `${tip.sha}\n`);
    return {
      code: EXIT.UP_TO_DATE,
      text: `${LOG_PREFIX} no se volverá a avisar de ${tip.sha.slice(0, 7)}; sí de versiones más nuevas.`,
    };
  }
  if (!isPending({ root, tip: tip.sha, upstream })) {
    return { code: EXIT.UP_TO_DATE, text: '' };
  }
  const snoozed = fs.existsSync(snoozeFile)
    ? fs.readFileSync(snoozeFile, 'utf8').trim()
    : '';
  if (snoozed === tip.sha) return { code: EXIT.UP_TO_DATE, text: '' };

  const { lines, total } = pendingCommits({ root, tip: tip.sha, upstream });
  const howTo =
    upstream.flow === 'snapshot'
      ? 'Para integrarlos: `node scripts/template-sync.js`.'
      : 'Para integrarlos (si el desarrollador acepta): `node scripts/merge-template-upstream.js` desde la rama a actualizar; hace el merge en una rama nueva y corre el gate. Solo si reporta conflictos, resuélvelos (en la flota NEOCORE con la skill `merge-fork-from-front-template`).';
  const count =
    total === null ? 'commits nuevos' : `${total} commit(s) nuevo(s)`;
  const list =
    lines.length > 0
      ? `\n${lines.map((line) => `  - ${line}`).join('\n')}`
      : '';
  const more =
    total !== null && total > lines.length
      ? `\n  … y ${total - lines.length} más`
      : '';
  const changelog = formatChangelog(changelogEntries({ root, tip: tip.sha }));
  return report(
    EXIT.PENDING,
    `el template base ${where} tiene ${count} que este proyecto no tiene (último: ${tip.sha.slice(0, 7)}):${list}${more}${changelog}\nAl avisar, resume esas novedades al desarrollador. ${howTo} Para no volver a avisar de esta versión: \`node scripts/check-template-upstream.js --snooze\`.`,
  );
}

/**
 * Lines the template added to template/CHANGELOG.md since the copy this
 * project has. That file belongs to the template and arrives with every sync,
 * so the project's copy is the last version it integrated; the root
 * CHANGELOG.md is the project's own. Projects synced before the move still
 * hold the template entries in their root CHANGELOG.md: that is the base
 * until their next sync.
 */
function changelogEntries({ root, tip, limit = CHANGELOG_LIMIT }) {
  const has = (spec) =>
    git(['cat-file', '-e', spec], { cwd: root }).status === 0;
  if (!has(`${tip}:${CHANGELOG_FILE}`)) return { lines: [], total: 0 };
  let range;
  if (has(`HEAD:${CHANGELOG_FILE}`)) {
    range = ['HEAD', tip, '--', CHANGELOG_FILE];
  } else if (has(`HEAD:${LEGACY_CHANGELOG_FILE}`)) {
    range = [`HEAD:${LEGACY_CHANGELOG_FILE}`, `${tip}:${CHANGELOG_FILE}`];
  } else {
    range = [EMPTY_TREE, tip, '--', CHANGELOG_FILE];
  }
  const result = git(['diff', '--no-color', '--unified=0', ...range], {
    cwd: root,
  });
  if (result.status !== 0) return { lines: [], total: 0 };
  const added = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1).trimEnd())
    .filter((line) => line.trim() !== '');
  return { lines: added.slice(0, limit), total: added.length };
}

function formatChangelog({ lines, total }) {
  if (lines.length === 0) return '';
  const more =
    total > lines.length ? `\n  … y ${total - lines.length} línea(s) más` : '';
  return `\nNovedades en ${CHANGELOG_FILE} del template:\n${lines.map((line) => `  ${line}`).join('\n')}${more}`;
}

/** SessionStart hook payload shared by Claude Code, Codex and Gemini CLI. */
function hookOutput(text) {
  return {
    hookSpecificOutput: {
      additionalContext: text,
      hookEventName: 'SessionStart',
    },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = check(args);
  } catch (error) {
    result = report(
      EXIT.UNREACHABLE,
      `error inesperado al revisar el template base: ${error.message}`,
    );
  }
  if (args.hook) {
    // Hook mode never blocks or fails the session. It prints the SessionStart
    // JSON that Claude Code, Codex and Gemini CLI all read
    // (hookSpecificOutput.additionalContext), or `{}` when there is nothing to
    // say (Gemini CLI requires JSON-only stdout).
    const silent =
      result.code === EXIT.UP_TO_DATE || result.code === EXIT.NOT_CONFIGURED;
    console.log(JSON.stringify(silent ? {} : hookOutput(result.text)));
    process.exit(0);
  }
  if (result.text) console.log(result.text);
  process.exit(result.code);
}

if (require.main === module) {
  main();
}

module.exports = {
  EXIT,
  LOCAL_REF_PREFIX,
  NEOCORE_UPSTREAM_URL,
  changelogEntries,
  classifyGitError,
  firstErrorLine,
  formatChangelog,
  git,
  gitOut,
  loadProjectUpstream,
  normalizeUrl,
  parseEnvFile,
  redact,
  resolveUpstream,
};
