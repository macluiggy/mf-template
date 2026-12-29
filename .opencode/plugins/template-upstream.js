// OpenCode (V2 plugin API) adapter of scripts/check-template-upstream.js.
// Runs the check once when the plugin loads (session start) and adds its
// message, if any, to the system context of every model call in the session.
// Claude Code, Codex and Gemini CLI use their SessionStart hooks instead.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'check-template-upstream.js');
const MAX_WAIT_MS = 90_000;

/** Resolves to the check's message, or '' when there is nothing to say. */
export function runCheck(script = SCRIPT, cwd = PROJECT_ROOT) {
  return new Promise((resolve) => {
    let stdout = '';
    let child;
    try {
      child = spawn('node', [script], { cwd });
    } catch {
      resolve('');
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve('');
    }, MAX_WAIT_MS);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(stdout.trim());
    });
  });
}

export default {
  id: 'template-upstream',
  async setup(ctx) {
    const message = runCheck();
    await ctx.session.hook('context', async (event) => {
      const text = await message;
      if (text) event.system.push({ text, type: 'text' });
    });
  },
};
