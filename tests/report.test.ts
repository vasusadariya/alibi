import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Item } from '../src/ledger.ts';
import { finishNight, finishWithReporter, preview, renderReport } from '../src/report.ts';
import { reporter, validateReporter } from '../src/reporter.ts';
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
  assert.match(report, /landed-issue\) — \[PR #4\].*caught 7 of 8 deliberate breaks/);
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

const answer = { headline: 'Review the night branch', summary: ['Start with the recorded evidence.', 'Review the changes before accepting them.'],
  priorities: [{ pr: 7, why: 'Start with the behavior proof.' }] };

test('Reporter rejects numbers, unknown and duplicate PRs, wrong sentence counts, markup and unverified success', () => {
  const known = new Set([7]);
  const validate = (value: unknown, merged = true) => validateReporter(JSON.stringify(value), known, merged);
  assert.deepEqual(validate(answer), answer);
  for (const invalid of [ { ...answer, headline: 'Review 2 fixes' }, { ...answer, headline: 'Review ٢ fixes' },
    { ...answer, headline: '[Open](https://example.test)' }, { ...answer, summary: ['Too short.'] },
    { ...answer, priorities: [{ pr: 8, why: 'Wrong reference.' }] }, { ...answer, priorities: [...answer.priorities, ...answer.priorities] },
    { ...answer, priorities: [{ pr: 7, why: 'First reason. Second reason.' }] } ]) assert.throws(() => validate(invalid));
  assert.throws(() => validate({ ...answer, headline: 'The repairs sailed through' }, false), /Unverified outcome/);
});

test('Reporter times out, retries within the global budget, and falls back', async t => {
  const { run } = fakeNight(t);
  let calls = 0;
  const result = await reporter(run, [], (_role, _thread, _input, signal) => {
    assert.ok(signal);
    calls++;
    return new Promise(() => {});
  }, value => value, () => {}, 80);
  assert.equal(calls, 2);
  assert.deepEqual(result, { origin: 'fallback' });
});

test('plain files and draft precede the Reporter; accepted prose survives a restart and preview stays fixed', async t => {
  const { root, ledger, run, clock } = fakeNight(t);
  const prUrl = 'https://example.test/pull/7';
  ledger.save(row(run.date, 'landed', { status: 'merged', pr: 7, prUrl, issueClosed: true }));
  const path = join(root, 'runs', run.date, 'report.md');
  const bodies: string[] = [];
  let opened = 0;
  let calls = 0;
  const ports = { draft() {
    assert.match(readFileSync(path, 'utf8'), /fixed fallback/);
    opened++;
    return 'https://example.test/pull/9';
  }, publish(_branch: string, review: { body: string }) { if (bodies.at(-1) !== review.body) bodies.push(review.body); },
  readPR: () => assert.fail('No in-progress merge'), deleteBranch: () => false };
  await finishWithReporter(root, ledger, run, ports, () => {}, clock.now(), async (_role, _thread, input) => {
    assert.equal(opened, 1);
    assert.match(bodies[0], /Review the draft.*pull\/9/);
    if (++calls === 1) return 'bad';
    assert.match(input, /Expected JSON only/);
    return JSON.stringify(answer);
  });
  const saved = ledger.run(run.date)!;
  assert.deepEqual(saved.reporter?.answer, answer);
  assert.match(readFileSync(path, 'utf8'), /Opening prose: Reporter model/);
  assert.match(bodies[1], /^# Review the night branch/);
  await finishWithReporter(root, ledger, { ...saved, finalized: false }, ports, () => {}, clock.now(), async () => assert.fail('Ask must not repeat'));
  assert.equal(bodies.length, 2);
  const bytes = readFileSync(path, 'utf8');
  assert.match(preview(root, run.date, ledger), /^# Fixes ready for review/);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});
