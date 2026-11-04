import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const INDEX = new URL('../src/index.js', import.meta.url).href;

/** Runs a tiny service with startWithCleanup in a child process, sends SIGTERM once it listens. */
function runAndStop(cleanupSource, env = {}) {
  const script = `
    import { createApp, startWithCleanup } from ${JSON.stringify(INDEX)};
    const { app } = createApp('shutdown-test');
    const server = startWithCleanup(app, 'shutdown-test', 0, ${cleanupSource});
    server.on('listening', () => console.log('READY'));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env } });
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('READY')) child.kill('SIGTERM');
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout }));
  });
}

test('cleanup is awaited before the process exits', async () => {
  const { code, stdout } = await runAndStop(`async () => { await new Promise((r) => setTimeout(r, 200)); console.log('CLEANED'); }`);
  assert.equal(code, 0);
  assert.match(stdout, /shutting down/);
  assert.match(stdout, /CLEANED/);
});

test('a failing cleanup is logged and the process still exits', async () => {
  const { code, stdout } = await runAndStop(`async () => { throw new Error('boom'); }`);
  assert.equal(code, 0);
  assert.match(stdout, /shutdown cleanup failed/);
});

test('a hanging cleanup is cut off by SHUTDOWN_TIMEOUT_MS with exit code 1', async () => {
  const { code } = await runAndStop(`() => new Promise(() => {})`, { SHUTDOWN_TIMEOUT_MS: '300' });
  assert.equal(code, 1);
});
