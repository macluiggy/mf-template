const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, 'check-template-upstream.js');
const {
  classifyGitError,
  resolveUpstream,
  NEOCORE_UPSTREAM_URL,
} = require('./check-template-upstream.js');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function newRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

function commit(dir, file, content, message) {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '--no-verify', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Runs the script with a clean environment (no inherited upstream config). */
function run(cwd, args = [], env = {}) {
  const clean = { ...process.env };
  for (const key of [
    'TEMPLATE_PRESET',
    'TEMPLATE_UPSTREAM_URL',
    'TEMPLATE_UPSTREAM_BRANCH',
    'TEMPLATE_UPSTREAM_CHECK_TTL_HOURS',
  ]) {
    delete clean[key];
  }
  return spawnSync('node', [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...clean, ...env },
  });
}

/** A template repo plus a fork that merged it (shared history). */
function setupMergeFork() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'template-upstream-'));
  const template = path.join(root, 'template');
  const fork = path.join(root, 'fork');
  newRepo(template);
  commit(template, 'a.txt', 'one\n', 'feat: a');
  execFileSync('git', ['clone', '-q', template, fork]);
  git(fork, 'config', 'user.email', 'test@example.com');
  git(fork, 'config', 'user.name', 'Test');
  git(fork, 'config', 'commit.gpgsign', 'false');
  // The fork's origin is its own repo, not the template.
  git(fork, 'remote', 'set-url', 'origin', path.join(root, 'fork-origin.git'));
  commit(fork, 'service.txt', 'fork\n', 'feat: fork code');
  const upstreamEnv = { TEMPLATE_UPSTREAM_URL: template };
  return { fork, root, template, upstreamEnv };
}

test('exit 3 and no output when no upstream is configured', () => {
  const { fork } = setupMergeFork();
  const result = run(fork);
  assert.equal(result.status, 3);
  assert.equal(result.stdout, '');
});

test('exit 0 when the fork already contains the upstream branch tip', () => {
  const { fork, upstreamEnv } = setupMergeFork();
  const result = run(fork, [], upstreamEnv);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('exit 1 and lists the pending commits when the upstream moved', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  commit(template, 'b.txt', 'two\n', 'feat: new template capability');
  const result = run(fork, [], upstreamEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /feat: new template capability/);
});

function writeAt(dir, file, content) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

function commitAt(dir, file, content, message) {
  writeAt(dir, file, content);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '--no-verify', '-m', message);
}

test('exit 1 shows the new template/CHANGELOG.md entries of the template', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  const base = '# Changelog\n\n## [Unreleased]\n\n- Old entry.\n';
  commitAt(template, 'template/CHANGELOG.md', base, 'docs: changelog');
  git(fork, 'pull', '-q', '--no-rebase', '--no-edit', template, 'main');
  commitAt(
    template,
    'template/CHANGELOG.md',
    base.replace(
      '- Old entry.',
      '- New capability for every fork.\n- Old entry.',
    ),
    'feat: new capability',
  );
  const result = run(fork, ['--ttl-hours', '0'], upstreamEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /template\/CHANGELOG\.md/);
  assert.match(result.stdout, /- New capability for every fork\./);
  assert.doesNotMatch(result.stdout, /Old entry/);
});

test('the fork root CHANGELOG.md is its own and is never reported', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  commitAt(
    template,
    'template/CHANGELOG.md',
    '- Template entry.\n',
    'docs: template',
  );
  git(fork, 'pull', '-q', '--no-rebase', '--no-edit', template, 'main');
  commitAt(
    fork,
    'CHANGELOG.md',
    '- Fork-only release note.\n',
    'docs: fork changelog',
  );
  commitAt(
    template,
    'template/CHANGELOG.md',
    '- Newer.\n- Template entry.\n',
    'docs: newer',
  );
  const result = run(fork, ['--ttl-hours', '0'], upstreamEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /- Newer\./);
  assert.doesNotMatch(result.stdout, /Fork-only|Template entry/);
});

test('before the move, compares against the template copy in the root CHANGELOG.md', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  const old = '# Changelog\n\n## [Unreleased]\n\n- Old entry.\n';
  commitAt(template, 'CHANGELOG.md', old, 'docs: changelog');
  git(fork, 'pull', '-q', '--no-rebase', '--no-edit', template, 'main');
  fs.mkdirSync(path.join(template, 'template'));
  git(template, 'mv', 'CHANGELOG.md', 'template/CHANGELOG.md');
  commitAt(
    template,
    'template/CHANGELOG.md',
    old.replace('- Old entry.', '- Moved changelog.\n- Old entry.'),
    'docs: move changelog',
  );
  const result = run(fork, ['--ttl-hours', '0'], upstreamEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /- Moved changelog\./);
  assert.doesNotMatch(result.stdout, /Old entry/);
});

test('exit 0 after the fork merges the new upstream commits', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  commit(template, 'b.txt', 'two\n', 'feat: b');
  git(fork, 'pull', '-q', '--no-rebase', '--no-edit', template, 'main');
  const result = run(fork, ['--ttl-hours', '0'], upstreamEnv);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('defaults to the main branch and honours TEMPLATE_UPSTREAM_BRANCH', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  git(template, 'switch', '-q', '-c', 'development');
  commit(template, 'dev.txt', 'dev\n', 'feat: only on development');
  git(template, 'switch', '-q', 'main');
  assert.equal(run(fork, [], upstreamEnv).status, 0);
  const onDevelopment = run(fork, ['--ttl-hours', '0'], {
    ...upstreamEnv,
    TEMPLATE_UPSTREAM_BRANCH: 'development',
  });
  assert.equal(onDevelopment.status, 1);
  assert.match(onDevelopment.stdout, /only on development/);
});

test('reads the upstream from .env when the environment has none', () => {
  const { fork, template } = setupMergeFork();
  commit(template, 'b.txt', 'two\n', 'feat: b');
  fs.writeFileSync(
    path.join(fork, '.env'),
    `# local\nTEMPLATE_UPSTREAM_URL="${template}"\n`,
  );
  assert.equal(run(fork).status, 1);
});

test('falls back to the committed .env.example', () => {
  const { fork, template } = setupMergeFork();
  commit(template, 'b.txt', 'two\n', 'feat: b');
  fs.writeFileSync(
    path.join(fork, '.env.example'),
    `TEMPLATE_UPSTREAM_URL=${template} # declared by the project\n`,
  );
  fs.writeFileSync(path.join(fork, '.env'), 'PORT=3000\n');
  assert.equal(run(fork).status, 1);
});

test('reuses the cached answer within the TTL and re-checks after it', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  assert.equal(run(fork, [], upstreamEnv).status, 0);
  commit(template, 'b.txt', 'two\n', 'feat: b');
  assert.equal(run(fork, [], upstreamEnv).status, 0, 'cached within 24 h');
  assert.equal(run(fork, ['--ttl-hours', '0'], upstreamEnv).status, 1);
});

test('--snooze silences the current pending tip until a newer one appears', () => {
  const { fork, template, upstreamEnv } = setupMergeFork();
  commit(template, 'b.txt', 'two\n', 'feat: b');
  assert.equal(run(fork, [], upstreamEnv).status, 1);
  assert.equal(run(fork, ['--snooze'], upstreamEnv).status, 0);
  assert.equal(run(fork, ['--ttl-hours', '0'], upstreamEnv).status, 0);
  commit(template, 'c.txt', 'three\n', 'feat: c');
  assert.equal(run(fork, ['--ttl-hours', '0'], upstreamEnv).status, 1);
});

test('exit 0 inside the template repository itself', () => {
  const { template } = setupMergeFork();
  git(template, 'remote', 'add', 'origin', template);
  const result = run(template, [], { TEMPLATE_UPSTREAM_URL: template });
  assert.equal(result.status, 0);
});

test('exit 2 when the upstream repository cannot be read', () => {
  const { fork, root } = setupMergeFork();
  const result = run(fork, [], {
    TEMPLATE_UPSTREAM_URL: path.join(root, 'does-not-exist'),
  });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /acceso/);
});

test('--hook always exits 0 and prints SessionStart hook JSON', () => {
  const { fork, root, upstreamEnv } = setupMergeFork();
  const upToDate = run(fork, ['--hook'], upstreamEnv);
  assert.equal(upToDate.status, 0);
  assert.deepEqual(JSON.parse(upToDate.stdout), {});
  const broken = run(fork, ['--hook'], {
    TEMPLATE_UPSTREAM_URL: path.join(root, 'does-not-exist'),
  });
  assert.equal(broken.status, 0);
  const output = JSON.parse(broken.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, 'SessionStart');
  assert.match(output.additionalContext, /código 2/);
});

test('snapshot projects compare against the sha in .template-sync', () => {
  const { fork, template } = setupMergeFork();
  const start = git(template, 'rev-parse', 'HEAD');
  git(fork, 'remote', 'add', 'template', template);
  fs.writeFileSync(
    path.join(fork, '.template-sync'),
    JSON.stringify({
      branch: 'main',
      remote: 'template',
      sha: start,
      template: 't',
    }),
  );
  assert.equal(run(fork).status, 0);
  commit(template, 'b.txt', 'two\n', 'feat: b');
  const result = run(fork, ['--ttl-hours', '0']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /template-sync\.js/);
});

test('resolveUpstream: env wins, then .template-sync, then the neocore preset', () => {
  assert.deepEqual(
    resolveUpstream({ env: { TEMPLATE_UPSTREAM_URL: 'https://x/t.git' } }),
    { branch: 'main', flow: 'merge', source: 'env', url: 'https://x/t.git' },
  );
  assert.equal(
    resolveUpstream({
      env: {},
      templateSync: {
        branch: 'main',
        remoteUrl: 'https://y/t.git',
        sha: 'abc',
      },
    }).flow,
    'snapshot',
  );
  assert.deepEqual(resolveUpstream({ env: { TEMPLATE_PRESET: 'neocore' } }), {
    branch: 'main',
    flow: 'merge',
    source: 'preset:neocore',
    url: NEOCORE_UPSTREAM_URL,
  });
  assert.equal(resolveUpstream({ env: { TEMPLATE_PRESET: 'generic' } }), null);
  assert.equal(resolveUpstream({ env: {} }), null);
});

test('classifyGitError separates missing access from missing network', () => {
  assert.equal(classifyGitError('fatal: Authentication failed for x'), 2);
  assert.equal(classifyGitError('remote: HTTP Basic: Access denied'), 2);
  assert.equal(classifyGitError('The requested URL returned error: 403'), 2);
  assert.equal(classifyGitError('remote: Repository not found.'), 2);
  assert.equal(classifyGitError('git@host: Permission denied (publickey).'), 2);
  assert.equal(
    classifyGitError(
      "fatal: unable to access 'x': Could not resolve host: gitads",
    ),
    4,
  );
  assert.equal(classifyGitError('Connection timed out'), 4);
  assert.equal(classifyGitError(''), 4);
});
