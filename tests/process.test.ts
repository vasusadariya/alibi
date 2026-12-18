import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { childEnv } from '../src/config.ts';
import { checkTestLock, claimLock } from '../src/lock.ts';
import { testCommand } from '../src/process.ts';

test('test supervisor runs one subprocess at a time and cleans up its lock', async t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-process-')));
  const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'run.lock'));
  t.after(() => { release(); rmSync(folder, { recursive: true, force: true }); });
  const run = () => testCommand('sleep', ['0.4'], folder, childEnv(), folder, 5000);
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const success = results.find(result => result.status === 'fulfilled');
  assert.equal(success?.value.code, 0);
  assert.doesNotThrow(() => checkTestLock(join(folder, 'test.lock')));
});
