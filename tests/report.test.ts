import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Item } from '../src/ledger.ts';
import { finishNight, renderReport } from '../src/report.ts';
import { fakeNight } from './night-fake.ts';

function row(date: string, id: string, update: Partial<Item> = {}): Item {
  return { date, id, issueKey: `${id}-issue`, reworks: 0, status: 'skipped', step: 'close', ...update };
}

test('reports count skipped issues by reason and name only completed jobs individually', t => {
  const { ledger, run } = fakeNight(t);
  const reason = 'Unsupported [source]\nfile';
  for (const item of [
    row(run.date, 'skipped1', { reason, issueKeys: ['quiet1', 'quiet2'] }),
    row(run.date, 'skipped2', { reason, issueKeys: ['quiet2', 'quiet3'] }),
    row(run.date, 'skipped3'),
    row(run.date, 'landed', { status: 'merged', pr: 4, prUrl: 'https://example.test/pull/4', issueClosed: true,
      witnessChecks: [{ name: 'mutants', ok: true, detail: '7 of 8 caught' }] }),
    row(run.date, 'rejected', { status: 'dropped', reason: `Witness failed\n${'long diagnostic '.repeat(30)}` }),
    row(run.date, 'prevented', { status: 'dropped', disposition: 'blocked', reason: 'Quality gate failed' }),
    row(run.date, 'deferred', { disposition: 'carried over', reason: 'Night window ended' }),
    row(run.date, 'historical', { reason: 'carried over at gate: deadline' }),
    row(run.date, 'pending', { status: 'queued' }),
    row(run.date, 'unclaimed', { disposition: 'carried over', reason: 'carried over at prepare: deadline' }),
  ]) ledger.save(item);
  run.draft = 'https://example.test/pull/9';
  const report = renderReport(run, ledger);
  assert.match(report, /\*\*Needs you:\*\* \[Review the draft\]\(https:\/\/example.test\/pull\/9\)/);
  assert.match(report, /landed-issue\) — \[PR #4\].*7 of 8 caught/);
  assert.match(report, /\*\*Dropped:\*\* rejected-issue — Witness failed/);
  assert.match(report, /\*\*Blocked:\*\* prevented-issue — Quality gate failed/);
  assert.match(report, /\*\*Carried over:\*\* deferred-issue — Night window ended/);
  assert.match(report, /\*\*Carried over:\*\* historical-issue — carried over at gate: deadline/);
  assert.match(report, /## Skipped issues\n- No reason recorded — 1 issue\n- Unsupported \\\[source\\\] file — 3 issues/);
  assert.match(report, /Never started:\*\* 2 jobs/);
  assert.doesNotMatch(report, /quiet[1-3]|skipped3-issue|pending-issue|unclaimed-issue|long diagnostic/);
});

test('finalizing a night persists the carried-over disposition in the ledger', t => {
  const { root, ledger, run, clock } = fakeNight(t);
  ledger.save(row(run.date, 'unfinished', { status: 'fixed', step: 'gate' }));
  run.stop = 'Deadline';
  finishNight(root, ledger, run, {
    draft: () => undefined,
    readPR: () => assert.fail('No merge to reconcile'),
    deleteBranch: () => assert.fail('No merged branch to clean'),
  }, () => {}, clock.now());
  const item = ledger.item('unfinished', run.date);
  assert.equal(item?.status, 'skipped');
  assert.equal(item?.disposition, 'carried over');
  assert.match(readFileSync(join(root, 'runs', run.date, 'report.md'), 'utf8'), /\*\*Carried over:\*\* unfinished-issue — carried over at gate: Deadline/);
});
