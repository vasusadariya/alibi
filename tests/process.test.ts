import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { childEnv } from '../src/config.ts';
import { checkTestLock, claimLock, lockProcessesAlive, processGroupAlive } from '../src/lock.ts';
import { testCommand } from '../src/process.ts';

test('lock owners ignore zombies but fail closed with live members or unavailable ps', () => {
  const alive = (stdout: string) => lockProcessesAlive(42, { status: 0, stdout });
  assert.equal(alive(' 42 Z+\n 77 S\n'), false);
  assert.equal(alive('42 Z\n42 Z+\n'), false);
  assert.equal(alive('42 Z\n42 S\n'), true);
  assert.equal(alive('42 R\n'), true);
  assert.equal(alive('42\n'), true);
  assert.equal(alive('77 S\n'), true);
  assert.equal(lockProcessesAlive(42, { status: null, error: new Error('ps unavailable'), stdout: '42 Z' }), true);
  assert.equal(lockProcessesAlive(42, { status: 1, stdout: '42 Z' }), true);
});

test('test supervisor runs one subprocess at a time and cleans up its lock', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-process-')));
  const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'run.lock'));
  t.after(() => { release(); rmSync(folder, { recursive: true, force: true }); });
  const run = () => testCommand('sleep', ['0.4'], folder, childEnv(), folder, 5000);
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value.unavailable).length, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value.code === 0).length, 1);
  assert.doesNotThrow(() => checkTestLock(join(folder, 'test.lock')));
});

test('a real hanging child is stopped and its whole group is gone before another test starts', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-process-')));
  const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'run.lock'));
  t.after(() => { release(); rmSync(folder, { recursive: true, force: true }); });
  const fixture = fileURLToPath(new URL('./hanging-test-fixture.ts', import.meta.url));
  const result = await testCommand(process.execPath, ['--experimental-strip-types', fixture], folder, childEnv(), folder, 1200);
  assert.equal(result.timedOut, true);
  assert.equal(result.unavailable, undefined);
  const pid = Number(/group:(\d+)/.exec(result.stdout)?.[1]);
  assert.ok(pid > 1, result.stdout);
  assert.equal(processGroupAlive(pid), false);
  assert.equal((await testCommand('sleep', ['0'], folder, childEnv(), folder, 5000)).code, 0);
});

test('a still-live test group gives a failed result, not an exception or a second test', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-process-')));
  const hanging = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  await once(hanging, 'spawn');
  t.after(async () => {
    const exited = once(hanging, 'exit');
    hanging.kill('SIGTERM');
    await exited;
    rmSync(folder, { recursive: true, force: true });
  });
  symlinkSync(String(hanging.pid), join(folder, 'test.lock'));
  const result = await testCommand('sleep', ['0'], folder, childEnv(), folder, 5000, process.pid, 50);
  assert.match(result.unavailable!, /previous Alibi test process is still running/);
  assert.equal(processGroupAlive(hanging.pid!), true);
});
