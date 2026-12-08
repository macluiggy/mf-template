const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, 'merge-template-upstream.js');
const PASS = 'node -e "process.exit(0)"';
const FAIL = 'node -e "process.exit(3)"';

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

function run(cwd, args = [], env = {}) {
  const clean = { ...process.env };
  for (const key of [
    'TEMPLATE_PRESET',
    'TEMPLATE_UPSTREAM_URL',
    'TEMPLATE_UPSTREAM_BRANCH',
    'TEMPLATE_SYNC_GATE',
  ]) {
    delete clean[key];
  }
  return spawnSync('node', [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...clean, ...env },
  });
}

/** A template plus a fork (shared history) on branch `development`. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'template-merge-'));
  const template = path.join(root, 'template');
  const fork = path.join(root, 'fork');
  newRepo(template);
  commit(template, 'shared.txt', 'base\n', 'feat: base');
  execFileSync('git', ['clone', '-q', template, fork]);
  git(fork, 'config', 'user.email', 'test@example.com');
  git(fork, 'config', 'user.name', 'Test');
  git(fork, 'config', 'commit.gpgsign', 'false');
  git(fork, 'remote', 'set-url', 'origin', path.join(root, 'fork-origin.git'));
  git(fork, 'switch', '-q', '-c', 'development');
  commit(fork, 'service.txt', 'fork\n', 'feat: fork code');
  return {
    env: { TEMPLATE_SYNC_GATE: PASS, TEMPLATE_UPSTREAM_URL: template },
    fork,
    root,
    template,
  };
}

test('merges the upstream into a new sync branch and runs the gate', () => {
  const { env, fork, template } = setup();
  const tip = commit(template, 'new.txt', 'new\n', 'feat: template change');
  const before = git(fork, 'rev-parse', 'development');
  const result = run(fork, [], env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const branch = git(fork, 'branch', '--show-current');
  assert.equal(branch, `chore/sync-template-${tip.slice(0, 7)}`);
  git(fork, 'merge-base', '--is-ancestor', tip, 'HEAD');
  assert.equal(git(fork, 'rev-parse', 'development'), before, 'base untouched');
  assert.match(
    git(fork, 'log', '-1', '--format=%s'),
    /^chore\(sync\): merge template/,
  );
  assert.match(result.stdout, /gate en verde/);
  assert.match(result.stdout, /development/);
});

test('prints the new template/CHANGELOG.md entries it merged', () => {
  const { env, fork, template } = setup();
  fs.mkdirSync(path.join(template, 'template'));
  commit(
    template,
    'template/CHANGELOG.md',
    '## [Unreleased]\n\n- Added: retry helper.\n',
    'feat: retry',
  );
  const result = run(fork, [], env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /template\/CHANGELOG\.md/);
  assert.match(result.stdout, /- Added: retry helper\./);
});

test('does nothing when the project already has the upstream tip', () => {
  const { env, fork } = setup();
  const result = run(fork, [], env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /al día/);
  assert.equal(git(fork, 'branch', '--show-current'), 'development');
});

test('stops with exit 1 and the conflicted files, merge left in progress', () => {
  const { env, fork, template } = setup();
  commit(template, 'shared.txt', 'template side\n', 'feat: template edit');
  commit(fork, 'shared.txt', 'fork side\n', 'feat: fork edit');
  const result = run(fork, [], env);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /shared\.txt/);
  assert.ok(fs.existsSync(path.join(fork, '.git', 'MERGE_HEAD')));
});

test('refuses a dirty working tree (exit 5) without creating anything', () => {
  const { env, fork, template } = setup();
  commit(template, 'new.txt', 'new\n', 'feat: template change');
  fs.writeFileSync(path.join(fork, 'service.txt'), 'edited\n');
  const result = run(fork, [], env);
  assert.equal(result.status, 5);
  assert.equal(git(fork, 'branch', '--show-current'), 'development');
});

test('reports a failing gate with exit 6 and keeps the merge', () => {
  const { env, fork, template } = setup();
  const tip = commit(template, 'new.txt', 'new\n', 'feat: template change');
  const result = run(fork, [], { ...env, TEMPLATE_SYNC_GATE: FAIL });
  assert.equal(result.status, 6, result.stdout + result.stderr);
  git(fork, 'merge-base', '--is-ancestor', tip, 'HEAD');
});

test('--no-gate merges without running the gate', () => {
  const { env, fork, template } = setup();
  commit(template, 'new.txt', 'new\n', 'feat: template change');
  const result = run(fork, ['--no-gate'], { ...env, TEMPLATE_SYNC_GATE: FAIL });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /sin gate/);
});

test('merges unrelated histories (fork created as a snapshot)', () => {
  const { env, root, template } = setup();
  const tip = commit(template, 'new.txt', 'new\n', 'feat: template change');
  const fork = path.join(root, 'unrelated');
  newRepo(fork);
  commit(fork, 'own.txt', 'own\n', 'feat: own start');
  const result = run(fork, [], env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  git(fork, 'merge-base', '--is-ancestor', tip, 'HEAD');
});

test('exit 3 without an upstream and exit 2 without access', () => {
  const { fork, root } = setup();
  assert.equal(run(fork, [], { TEMPLATE_SYNC_GATE: PASS }).status, 3);
  const noAccess = run(fork, [], {
    TEMPLATE_SYNC_GATE: PASS,
    TEMPLATE_UPSTREAM_URL: path.join(root, 'missing'),
  });
  assert.equal(noAccess.status, 2);
  assert.match(noAccess.stdout, /acceso/);
});

test('projects on the template-sync flow are sent to template-sync.js (exit 5)', () => {
  const { fork, template } = setup();
  git(fork, 'remote', 'add', 'template', template);
  fs.writeFileSync(
    path.join(fork, '.template-sync'),
    JSON.stringify({
      branch: 'main',
      remote: 'template',
      sha: git(template, 'rev-parse', 'HEAD'),
      template: 't',
    }),
  );
  git(fork, 'add', '.template-sync');
  git(fork, 'commit', '-q', '--no-verify', '-m', 'chore: state');
  const result = run(fork, [], { TEMPLATE_SYNC_GATE: PASS });
  assert.equal(result.status, 5);
  assert.match(result.stdout, /template-sync\.js/);
});
