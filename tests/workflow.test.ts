import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../src/config.ts';
import { test } from 'node:test';
import { fakeItem, fixSha, otherSha } from './fake-item.ts';
import { gateResult, scanRefArgs } from '../src/sonar.ts';

for (const failure of ['error', 'timeout', 'not computed', 'scanner disagreement']) {
  test(`a gate ${failure} never merges`, async t => {
    const f = fakeItem(t);
    f.ops.gate = async () => {
      if (failure === 'error' || failure === 'timeout') throw new Error(failure);
      return gateResult(failure === 'not computed' ? 'NONE' : 'OK', fixSha, 'analysis-1', false);
    };
    await f.run();
    assert.deepEqual(f.calls.merges, []);
    assert.equal(f.pr.isDraft, true);
    assert.equal(f.calls.rejections, 3);
    assert.equal(f.saved().reworks, 2);
    assert.equal(f.saved().status, 'dropped');
  });
}

test('only PR scans ask the scanner to wait for a quality gate', t => {
  const { pr } = fakeItem(t);
  assert.deepEqual(scanRefArgs(pr.baseRefName), [`branch.name=${pr.baseRefName}`]);
  assert.ok(scanRefArgs(pr.headRefName, pr).includes('qualitygate.wait=true'));
});

test('success merges exactly the scanned commit and records issue closure', async t => {
  const f = fakeItem(t);
  await f.run();
  assert.deepEqual(f.calls.merges, [fixSha]);
  assert.equal(f.saved().gatedSha, fixSha);
  assert.equal(f.saved().analysisId, 'analysis-1');
  assert.equal(f.saved().status, 'merged');
  assert.equal(f.saved().issueClosed, true);
  assert.equal(f.calls.refreshes, 1);
});

test('a head move after ready blocks the merge', async t => {
  const f = fakeItem(t);
  f.ops.ready = () => { f.pr.isDraft = false; f.pr.headRefOid = otherSha; };
  await f.run();
  assert.deepEqual(f.calls.merges, []);
  assert.equal(f.pr.isDraft, true);
  assert.equal(f.saved().status, 'dropped');
});

test('GitHub head matching also rejects a move at merge time', async t => {
  const f = fakeItem(t);
  let attempted = false;
  f.ops.merge = (_pr, sha) => {
    attempted = true;
    assert.equal(sha, fixSha);
    f.pr.headRefOid = otherSha;
    throw new Error('GitHub rejected a head mismatch');
  };
  await f.run();
  assert.ok(attempted);
  assert.deepEqual(f.calls.merges, []);
  assert.equal(f.saved().status, 'dropped');
});

test('a restart reconciles a merge GitHub completed before the ledger recorded it', async t => {
  const f = fakeItem(t);
  const merge = f.ops.merge;
  f.ops.merge = (...args) => { merge(...args); throw new Error('lost merge response'); };
  await assert.rejects(f.run(), /lost merge response/);
  assert.equal(f.saved().step, 'merge');
  assert.equal(f.saved().status, 'gated');
  assert.equal(f.pr.state, 'MERGED');
  f.restart();
  f.ops.merge = () => { assert.fail('Merge must not be sent a second time'); };
  await f.run();
  assert.deepEqual(f.calls.merges, [fixSha]);
  assert.equal(f.calls.gates, 1);
  assert.equal(f.calls.prepares, 1);
  assert.ok(f.logs.includes('merge reconciled'));
  assert.equal(f.saved().status, 'merged');
});

test('a killed Omega process resumes after a persisted fake GitHub merge', async t => {
  const f = fakeItem(t);
  const fixture = fileURLToPath(new URL('./crash-fixture.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['--experimental-strip-types', fixture, f.root], {
    env: childEnv(), encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(readFileSync(join(f.root, 'fake-github-merge'), 'utf8'), fixSha);
  f.restart();
  assert.equal(f.saved().step, 'merge');
  assert.equal(f.saved().outcome, undefined);
  f.pr.state = 'MERGED';
  f.ops.merge = () => assert.fail('An externally completed merge must not be repeated');
  await f.run();
  assert.equal(f.saved().status, 'merged');
  assert.equal(f.calls.prepares, 0);
  assert.equal(f.calls.gates, 0);
  assert.ok(f.logs.includes('merge reconciled'));
});

test('rework count survives a restart', async t => {
  const f = fakeItem(t);
  let gateCalls = 0;
  f.ops.gate = async () => { gateCalls++; return { ok: false, detail: 'Gate unavailable' }; };
  const edit = f.ops.edit;
  f.ops.edit = async (...args) => {
    if (args[1].reworks === 1) throw new Error('stopped after first rejection');
    return edit(...args);
  };
  await assert.rejects(f.run(), /stopped after first rejection/);
  assert.equal(f.saved().reworks, 1);
  f.restart();
  f.ops.edit = edit;
  await f.run();
  assert.equal(f.saved().reworks, 2);
  assert.equal(gateCalls, 3);
  assert.equal(f.saved().status, 'dropped');
});

test('Tirion exit 0 with no diff is a failed attempt', async t => {
  const f = fakeItem(t);
  f.ops.validate = () => ({ name: 'diff', ok: false, detail: 'No expected diff' });
  await f.run();
  assert.equal(f.calls.edits, 3);
  assert.equal(f.calls.gates, 0);
  assert.equal(f.saved().status, 'dropped');
  assert.equal(f.saved().reason, 'No expected diff');
});

test('a changed witness rejects the fix before the gate', async t => {
  const f = fakeItem(t);
  f.ops.recheck = async () => [{ name: 'witness hash', ok: false, detail: 'Witness file changed' }];
  f.ops.fixCommit = () => assert.fail('A rejected fix must not be committed');
  await f.run();
  assert.equal(f.calls.gates, 0);
  assert.equal(f.saved().reason, 'Witness file changed');
});

for (const status of ['merged', 'dropped', 'skipped'] as const) {
  test(`an already ${status} item is never run again`, async t => {
    const f = fakeItem(t);
    f.update({ status });
    await f.run();
    assert.equal(f.calls.prepares, 0);
    assert.equal(f.calls.edits, 0);
    assert.equal(f.logs.length, 0);
  });
}
