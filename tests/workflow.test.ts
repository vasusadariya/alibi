import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../src/config.ts';
import { test } from 'node:test';
import { fakeItem, fixSha, otherSha } from './fake-item.ts';
import { gateDecision, gateEvidence, scanRefArgs } from '../src/sonar.ts';
import { prompt } from '../src/tirion.ts';

for (const failure of ['error', 'timeout', 'not computed', 'scanner disagreement', 'wrong SHA']) {
  test(`a gate ${failure} pauses without a rework or merge`, async t => {
    const f = fakeItem(t);
    let attempts = 0;
    const gate = f.ops.gate;
    f.ops.gate = async () => {
      attempts++;
      if (failure === 'wrong SHA') return { ok: false, sha: otherSha, analysisId: 'other', detail: 'real gate for another SHA' };
      if (failure === 'error' || failure === 'timeout') throw new Error(failure);
      gateDecision(failure === 'not computed' ? 'NONE' : 'OK', 'unknown');
      assert.fail('Inconclusive gate must throw');
    };
    await assert.rejects(f.run(), /service retries exhausted/);
    assert.deepEqual(f.calls.merges, []);
    assert.equal(f.pr.isDraft, true);
    assert.equal(f.calls.rejections, 0);
    assert.equal(f.calls.edits, 2);
    assert.equal(f.saved().reworks, 0);
    assert.equal(f.saved().step, 'gate');
    assert.equal(attempts, 4);
    assert.deepEqual(f.calls.backoff, [1000, 2000, 4000]);
    f.restart();
    f.ops.gate = gate;
    await f.run();
    assert.equal(f.calls.edits, 2);
    assert.equal(f.saved().status, 'merged');
  });
}

for (const service of ['push', 'open', 'review', 'clearRejection'] as const) {
  test(`${service} failure exhausts retries without spending a rework`, async t => {
    const f = fakeItem(t);
    const original = f.ops[service];
    let attempts = 0;
    f.ops[service] = () => { attempts++; throw new Error('service unavailable'); };
    await assert.rejects(f.run(), /service retries exhausted/);
    assert.equal(attempts, 4);
    assert.equal(f.saved().reworks, 0);
    assert.equal(f.saved().step, 'gate');
    assert.equal(f.calls.edits, 2);
    assert.equal(f.calls.merges.length, 0);
    Object.assign(f.ops, { [service]: original });
    await f.run();
    assert.equal(f.calls.gates, 1);
    assert.equal(f.saved().status, 'merged');
  });
}

const rejected = (detail: string) => ({ ok: false as const, sha: fixSha, analysisId: 'failed-analysis', detail });

test('a real gate failure sends redacted evidence to Tirion and clears the label after rework passes', async t => {
  const f = fakeItem(t);
  const originalGate = f.ops.gate;
  const originalEdit = f.ops.edit;
  const detail = gateEvidence([{ status: 'ERROR', metricKey: 'new_coverage', actualValue: '65', comparator: 'LT', errorThreshold: '80' }],
    [{ key: 'new', rule: 'typescript:S1', file: 'src/foo.ts', line: 5, message: `Remove the extra branch (fake-secret at /Users/alibi/temp); ${'x'.repeat(4000)}` }]);
  f.ops.gate = async (item, ...args) => item.reworks ? originalGate(item, ...args) : rejected(detail);
  f.ops.edit = async (stage, item, plan) => {
    if (item.reworks) {
      assert.ok(item.reason && item.reason.length < 3000);
      const text = prompt(stage, plan, item.reason);
      assert.match(text, /new_coverage: 65 \(LT 80\)/);
      assert.match(text, /typescript:S1 src\/foo.ts:5 — Remove the extra branch/);
      assert.doesNotMatch(text, /fake-secret|\/Users\/alibi/);
    }
    return originalEdit(stage, item, plan);
  };
  await f.run();
  assert.equal(f.saved().reworks, 1);
  assert.equal(f.calls.rejections, 1);
  assert.equal(f.calls.cleared, 1);
  assert.match(f.calls.reviews[1].body, /analysisId=failed-analysis/);
  assert.match(f.calls.reviews.at(-1)!.body, /analysisId=analysis-1/);
  assert.equal(f.saved().status, 'merged');
});

test('only agreeing scanner and API decisions authorize a gate outcome', () => {
  assert.equal(gateDecision('ERROR', 'failed'), false);
  assert.equal(gateDecision('OK', 'passed'), true);
  assert.throws(() => gateDecision('ERROR', 'passed'), /No confirmed/);
  assert.throws(() => gateDecision('NONE', 'failed'), /No confirmed/);
});

test('a gate rejection is not applied after the head changes while updating the review', async t => {
  const f = fakeItem(t);
  f.ops.gate = async () => rejected('Coverage below threshold');
  f.ops.review = () => { f.pr.headRefOid = otherSha; };
  await assert.rejects(f.run(), /head moved/);
  assert.equal(f.calls.rejections, 0);
  assert.equal(f.saved().reworks, 0);
  assert.deepEqual(f.calls.merges, []);
});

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
  await assert.rejects(f.run(), /head moved/);
  assert.deepEqual(f.calls.merges, []);
  assert.equal(f.pr.isDraft, true);
  assert.equal(f.saved().reworks, 0);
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
  await assert.rejects(f.run(), /head moved/);
  assert.ok(attempted);
  assert.deepEqual(f.calls.merges, []);
  assert.equal(f.saved().reworks, 0);
});

test('a restart reconciles a merge GitHub completed before the ledger recorded it', async t => {
  const f = fakeItem(t);
  const merge = f.ops.merge;
  const view = f.ops.pr;
  f.ops.merge = (...args) => {
    merge(...args);
    f.ops.pr = () => { throw new Error('GitHub offline after merge'); };
    throw new Error('lost merge response');
  };
  await assert.rejects(f.run(), /GitHub offline after merge/);
  assert.equal(f.saved().step, 'merge');
  assert.equal(f.saved().status, 'gated');
  assert.equal(f.pr.state, 'MERGED');
  f.restart();
  f.ops.pr = view;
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
  const child = spawnSync(process.execPath, ['--experimental-strip-types', fixture], {
    cwd: f.root, env: childEnv(), encoding: 'utf8', timeout: 15_000,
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
  f.ops.gate = async () => { gateCalls++; return rejected('Coverage below threshold'); };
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
