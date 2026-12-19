import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEdit, permissionRefused } from '../src/tirion.ts';
import { checkTirionLock, guardedTirion, tirionExecutable } from '../src/tirion-guard.ts';

const worker = fileURLToPath(new URL('./tirion-guard-fixture.ts', import.meta.url));

function fixture(t: TestContext) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-tirion-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'worktree');
  mkdirSync(root);
  const decoy = join(folder, 'tirion');
  writeFileSync(decoy, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  writeFileSync(join(folder, 'fake-tirion'), `#!/usr/bin/env node
const fs = require('node:fs');
const task = fs.readFileSync(0, 'utf8');
if (task.startsWith('fake prompt')) {
  console.log(JSON.stringify({ task, args: process.argv.slice(2) }));
  console.error('fake stderr');
  process.exitCode = 7;
} else if (task === 'deny read') {
  const args = process.argv.slice(2);
  if (args[args.indexOf('--format') + 1] !== 'jsonl') process.exit(99);
  console.log(JSON.stringify({ type: 'tool_call_started', data: { call_id: '1', tool_name: 'read_slice', input: { path: 'node_modules/canary' } } }));
  console.log(JSON.stringify({ type: 'approval_denied', data: { toolCallId: '1', reason: 'canary' } }));
  fs.writeFileSync(args[args.indexOf('--result-file') + 1], JSON.stringify({ stop_reason: 'fail_on_ask' }));
  process.exitCode = 1;
} else {
  process.on('SIGTERM', () => {});
  setInterval(() => fs.appendFileSync('writes', '.'), 20);
  setTimeout(() => process.exit(0), 8000);
  fs.writeFileSync('starting', String(process.pid));
  fs.renameSync('starting', 'started');
}
`, { mode: 0o700 });
  function launch(mode: 'receipt' | 'edit' | 'denial') {
    const child = spawn(process.execPath, ['--experimental-strip-types', worker, mode], {
      cwd: root, detached: true, env: { ...process.env, PATH: `${folder}:${dirname(process.execPath)}:/usr/bin:/bin` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const done = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
    return { pid: child.pid!, done };
  }
  return { folder, root, launch };
}

async function until(check: () => boolean, detail: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, detail);
    await delay(20);
  }
}

test('guard preserves the Tirion subprocess stdout, stdin, stderr and exit status through Omega', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const run = await f.launch('receipt').done;
  assert.equal(run.code, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.exitCode, 7);
  assert.deepEqual(JSON.parse(result.stdout), { task: 'fake prompt\n--mode build', args: [
    '--prompt', '-', '--mode', 'ask', '--access', 'manual', '--prompt-permission-mode', 'fail-on-ask',
    '--format', 'result-json', '--timeout', '10', '--ephemeral',
  ] });
  assert.equal(existsSync(join(f.folder, 'ledger.sqlite')), false);
  assert.equal(result.stderr.trim(), 'fake stderr');
  assert.doesNotThrow(() => checkTirionLock(f.folder));
  assert.equal(existsSync(join(f.folder, 'tirion.lock')), false);
});

test('guard forwards only sanitized permission evidence from the stream', { skip: process.platform === 'win32' }, async t => {
  const run = await fixture(t).launch('denial').done;
  assert.equal(run.code, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  const edit = parseEdit(result.exitCode, result.stdout, '', 'failed');
  assert.ok(permissionRefused(edit));
  assert.deepEqual(edit.refusal, { tool: 'read_slice', path: 'node_modules/[dependency]' });
  assert.doesNotMatch(result.stdout, /canary/);
});

test('guard launch contains only the fixed wrapper and rejects relative executable configuration', () => {
  const { command, args } = guardedTirion();
  assert.equal(command, process.execPath);
  assert.deepEqual(args.slice(0, -1), ['--disable-warning=ExperimentalWarning', '--experimental-strip-types']);
  assert.match(args.at(-1)!, /\/src\/tirion-child\.ts$/);
  assert.throws(() => tirionExecutable('tirion'), /trusted absolute/);
  assert.equal(tirionExecutable(process.execPath), realpathSync(process.execPath));
});

test('after worker SIGKILL the new worker is blocked until the real Tirion subprocess stops', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const run = f.launch('edit');
  const started = join(f.root, 'started');
  await until(() => existsSync(started), 'fake Tirion did not start');
  const tirionPid = Number(readFileSync(started, 'utf8'));
  const group = Number(readlinkSync(join(f.folder, 'tirion.lock')));
  assert.ok(tirionPid > 1 && group > 1 && tirionPid !== group && group !== run.pid);

  // Delay the reaper to deterministically exercise the barrier before its poll.
  process.kill(group, 'SIGSTOP');
  try {
    process.kill(-run.pid, 'SIGKILL');
    assert.equal((await run.done).signal, 'SIGKILL');
    process.kill(tirionPid, 0);
    assert.throws(() => checkTirionLock(f.folder), /previous Tirion process group is still running/);
  } finally {
    process.kill(group, 'SIGCONT');
  }

  await until(() => {
    try { checkTirionLock(f.folder); return true; } catch (error) {
      assert.match(String(error), /previous Tirion process group is still running/);
      return false;
    }
  }, 'orphaned Tirion group did not stop');
  let reaped = false;
  try { process.kill(tirionPid, 0); } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
    reaped = true;
  }
  if (!reaped) {
    const status = spawnSync('/bin/ps', ['-p', String(tirionPid), '-o', 'stat='], { encoding: 'utf8' });
    assert.equal(status.error, undefined);
    assert.match(status.stdout.trim(), /^(?:Z\S*)?$/, 'real fake Tirion must be gone or a zombie');
  }

  const writes = join(f.root, 'writes');
  writeFileSync(writes, 'restart owns worktree');
  const next = await f.launch('receipt').done;
  assert.equal(JSON.parse(next.stdout).exitCode, 7, next.stderr);
  assert.equal(readFileSync(writes, 'utf8'), 'restart owns worktree');
});
