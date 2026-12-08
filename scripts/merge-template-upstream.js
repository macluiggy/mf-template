#!/usr/bin/env node
/**
 * Merges the latest commits of the template base (upstream) into a new
 * branch of this project and runs the verification gate.
 *
 * Deterministic on purpose: an agent (or a person) only steps in when this
 * script reports conflicts. Never pushes and never opens a merge request.
 *
 * Usage (from the branch to update, with a clean working tree):
 *   node scripts/merge-template-upstream.js [--no-gate]
 *
 * Gate command: TEMPLATE_SYNC_GATE (default "bun run build && bun run test").
 *
 * Exit codes:
 *   0 merged and gate green (or already up to date)
 *   1 conflicts: the merge is left in progress on the sync branch
 *   2 no access to the template repository
 *   3 no upstream configured
 *   4 network error, VPN or timeout
 *   5 local precondition failed (dirty tree, branch exists, snapshot flow)
 *   6 merged, but the gate failed
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  classifyGitError,
  EXIT: CHECK_EXIT,
  changelogEntries,
  firstErrorLine,
  formatChangelog,
  git,
  gitOut,
  LOCAL_REF_PREFIX,
  loadProjectUpstream,
  redact,
} = require('./check-template-upstream.js');

const EXIT = {
  CONFLICTS: 1,
  GATE_FAILED: 6,
  NO_ACCESS: 2,
  NOT_CONFIGURED: 3,
  OK: 0,
  PRECONDITION: 5,
  UNREACHABLE: 4,
};
const DEFAULT_GATE = 'bun run build && bun run test';
const FETCH_TIMEOUT_MS = 120_000;

function fail(code, message) {
  console.log(message);
  return code;
}

function mergeUpstream(args) {
  const root = gitOut(['rev-parse', '--show-toplevel'], process.cwd());
  if (!root)
    return fail(EXIT.PRECONDITION, 'No estás dentro de un repositorio git.');

  const { env, upstream } = loadProjectUpstream(root);
  if (!upstream) {
    return fail(
      EXIT.NOT_CONFIGURED,
      'Este proyecto no tiene template base configurado (TEMPLATE_UPSTREAM_URL, .template-sync o TEMPLATE_PRESET=neocore).',
    );
  }
  if (upstream.flow === 'snapshot') {
    return fail(
      EXIT.PRECONDITION,
      'Este proyecto se creó con scripts/template-sync.js: actualízalo con `node scripts/template-sync.js`, no con un merge.',
    );
  }

  if (gitOut(['status', '--porcelain'], root)) {
    return fail(
      EXIT.PRECONDITION,
      'Hay cambios sin commitear: haz commit o stash antes de integrar el template base.',
    );
  }
  const base = gitOut(['branch', '--show-current'], root);
  if (!base) {
    return fail(
      EXIT.PRECONDITION,
      'HEAD no está en una rama: cámbiate a la rama que quieres actualizar.',
    );
  }

  const where = `${redact(upstream.url)} (${upstream.branch})`;
  const localRef = `${LOCAL_REF_PREFIX}${upstream.branch}`;
  const fetched = git(
    [
      'fetch',
      '--no-tags',
      '--quiet',
      upstream.url,
      `+refs/heads/${upstream.branch}:${localRef}`,
    ],
    { cwd: root, timeout: FETCH_TIMEOUT_MS },
  );
  if (fetched.status !== 0) {
    const detail = firstErrorLine(fetched.stderr) || 'timeout';
    if (
      fetched.status !== null &&
      classifyGitError(fetched.stderr) === CHECK_EXIT.NO_ACCESS
    ) {
      return fail(
        EXIT.NO_ACCESS,
        `No tienes acceso al repositorio del template base ${where} (${detail}). Comunícate con el/los administrador(es) de ese repositorio para que te den acceso de lectura.`,
      );
    }
    return fail(
      EXIT.UNREACHABLE,
      `No pude descargar el template base ${where}: sin red, VPN o timeout (${detail}).`,
    );
  }

  const tip = gitOut(['rev-parse', localRef], root);
  if (
    git(['merge-base', '--is-ancestor', tip, 'HEAD'], { cwd: root }).status ===
    0
  ) {
    return fail(
      EXIT.OK,
      `${base} ya está al día con el template base ${where}.`,
    );
  }

  const short = tip.slice(0, 7);
  const branch = `chore/sync-template-${short}`;
  if (
    gitOut(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root)
  ) {
    return fail(
      EXIT.PRECONDITION,
      `La rama ${branch} ya existe: bórrala o termina ese sync primero.`,
    );
  }
  git(['switch', '-q', '-c', branch], { cwd: root });

  // Read before merging: the project still holds the changelog last integrated.
  const changelog = formatChangelog(
    changelogEntries({ limit: 200, root, tip }),
  );
  const message = `chore(sync): merge template ${short}`;
  const mergeArgs = ['merge', '--no-ff', '--no-edit', '-m', message, tip];
  let merged = git(mergeArgs, { cwd: root });
  if (merged.status !== 0 && /unrelated histories/.test(merged.stderr)) {
    merged = git(
      [
        ...mergeArgs.slice(0, 1),
        '--allow-unrelated-histories',
        ...mergeArgs.slice(1),
      ],
      {
        cwd: root,
      },
    );
  }
  if (merged.status !== 0) {
    const conflicted = (
      gitOut(['diff', '--name-only', '--diff-filter=U'], root) || ''
    )
      .split('\n')
      .filter(Boolean);
    if (conflicted.length === 0) {
      git(['merge', '--abort'], { cwd: root });
      git(['switch', '-q', base], { cwd: root });
      git(['branch', '-D', branch], { cwd: root });
      return fail(
        EXIT.PRECONDITION,
        `git merge falló: ${firstErrorLine(merged.stderr) || merged.stderr.trim()}`,
      );
    }
    return fail(
      EXIT.CONFLICTS,
      [
        `Merge del template base ${where} en ${branch} (desde ${base}) con ${conflicted.length} conflicto(s):`,
        ...conflicted.map((file) => `  - ${file}`),
        ...(changelog ? [changelog.trim()] : []),
        'Resuelve SOLO esos archivos (en la flota NEOCORE, con la skill merge-fork-from-front-template), luego',
        '`git add <archivos>` y `git commit --no-edit`, y corre el gate: bun run build && bun run test.',
        `Para descartar: git merge --abort && git switch ${base} && git branch -D ${branch}`,
      ].join('\n'),
    );
  }

  const next = `${changelog ? `${changelog.trim()}\n` : ''}Siguiente paso: revisa el diff (git diff ${base}...${branch}), haz push de ${branch} y abre un MR hacia ${base}${changelog ? ' con esas novedades en la descripción' : ''}.`;
  if (args.includes('--no-gate')) {
    return fail(
      EXIT.OK,
      `Merge del template base ${where} listo en ${branch} (sin gate).\n${next}`,
    );
  }

  const gate = env.TEMPLATE_SYNC_GATE || DEFAULT_GATE;
  const log = path.join(os.tmpdir(), `template-sync-gate-${short}.log`);
  console.log(`Merge listo en ${branch}. Corriendo el gate: ${gate}`);
  const result = spawnSync(gate, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    shell: true,
  });
  fs.writeFileSync(log, `${result.stdout ?? ''}${result.stderr ?? ''}`);
  if (result.status !== 0) {
    return fail(
      EXIT.GATE_FAILED,
      `El merge quedó en ${branch}, pero el gate falló (log: ${log}). Arregla lo que rompió el merge antes de hacer push.`,
    );
  }
  return fail(
    EXIT.OK,
    `Merge del template base ${where} en ${branch}: gate en verde.\n${next}`,
  );
}

if (process.argv[1] === __filename) {
  process.exitCode = mergeUpstream(process.argv.slice(2));
}

module.exports = { EXIT, mergeUpstream };
