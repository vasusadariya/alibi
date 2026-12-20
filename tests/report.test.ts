import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Item } from '../src/ledger.ts';
import { dropKind, finishNight, finishWithReporter, localTime, preview, renderReport, stopSummary } from '../src/report.ts';
import { rankedPRs } from '../src/report-facts.ts';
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
  assert.throws(() => validate({ ...answer, headline: 'The repairs sailed through' }, false), /headline:.*when no fixes merged/);
});

test('Reporter reuses the single-fence parser and retries with the exact safe field error it logs', async t => {
  const { run, logs, emit } = fakeNight(t);
  const fenced = '```json\r\n' + JSON.stringify(answer) + '\r\n```';
  assert.deepEqual(validateReporter(fenced, new Set([7]), true), answer);
  assert.throws(() => validateReporter(`${fenced}\n${fenced}`, new Set([7]), true), /Invalid JSON/);
  assert.throws(() => validateReporter(`intro\n${fenced}`, new Set([7]), true), /Invalid JSON/);
  assert.throws(() => validateReporter(JSON.stringify({ ...answer, 'private-canary': 'hidden' }), new Set([7]), true),
    { message: 'answer: remove unexpected fields' });
  let calls = 0;
  const result = await reporter(run, [fix(run.date, 7)], async (_role, _thread, input) => {
    if (++calls === 1) return JSON.stringify({ ...answer, priorities: [{ pr: 7, why: 'Check item 5.' }] });
    const error = 'priorities[0].why: remove digits from prose';
    assert.equal(JSON.parse(input).previousRejection, error);
    assert.equal(logs.find(row => row.event === 'agent step-error')?.detail, error);
    return fenced;
  }, value => value, emit);
  assert.equal(calls, 2);
  assert.deepEqual(result, { origin: 'model', answer });
});

test('report text handles caught counts and stop punctuation in ordinary, malformed and long reasons', () => {
  assert.equal(dropKind('Result: 7 of 8 CAUGHT; survived a change'), 'Behavior proof did not pass');
  assert.equal(dropKind('7 of 8 caught; compiler failed'), 'Typecheck failed');
  for (const reason of ['7 of caught', '7 of eight caught', '7 of 8  caught']) assert.equal(dropKind(reason), reason);
  const digits = '9'.repeat(200_000);
  assert.equal(dropKind(`${digits} of 8 caught`), 'Behavior proof did not pass');
  assert.equal(dropKind(`${digits} of 8 not caught`), `${digits} of 8 not caught`);
  assert.equal(stopSummary('Job limit reached!?: details'), 'Job limit reached');
  assert.equal(stopSummary('Outage.\r\nDetails'), 'Outage');
  assert.equal(stopSummary(':: truncated'), '');
  assert.equal(stopSummary('Internal? question'), 'Internal? question');
  assert.equal(stopSummary(`Stopped${'!'.repeat(200_000)}: details`), 'Stopped');
  const malformed = `${'!'.repeat(200_000)} other`;
  assert.equal(stopSummary(malformed), malformed);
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
    assert.match(input, /Invalid JSON/);
    return JSON.stringify(answer);
  });
  const saved = ledger.run(run.date)!;
  assert.deepEqual(saved.reporter?.answer, answer);
  assert.match(readFileSync(path, 'utf8'), /Opening prose: Reporter model/);
  assert.match(bodies[1], /^# Review the night branch/);
  assert.match(bodies[1], /\[PR #7\].*Merged fix\. Start with the behavior proof\./);
  await finishWithReporter(root, ledger, { ...saved, finalized: false }, ports, () => {}, clock.now(), async () => assert.fail('Ask must not repeat'));
  assert.equal(bodies.length, 2);
  const bytes = readFileSync(path, 'utf8');
  assert.match(preview(root, run.date, ledger), /^# 1 fix ready for review, 0 dropped/);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

function fix(date: string, pr: number, options: { caught?: number; risk?: 'low' | 'medium' | 'high'; lines?: number;
  rule?: string; proof?: 'type-only'; message?: string; name?: string } = {}): Item {
  return row(date, String(pr), { status: 'merged', pr, prUrl: `https://example.test/pull/${pr}`, issueClosed: true,
    plan: { itemId: 'abcdef0123456789', issueKey: String(pr), file: 'src/times.ts', line: 1,
      functionName: options.name ?? 'parseAgeHours', rule: options.rule ?? 'typescript:S3358',
      risk: options.risk ?? 'low', preserve: 'Return hours', proof: options.proof, message: options.message },
    fixChecks: [
      ...(options.caught === undefined ? [] : [{ name: 'mutants', ok: true, detail: `${options.caught} of 8 caught` }]),
      ...(options.lines === undefined ? [] : [{ name: 'fix diff guard', ok: true, detail: `fix diff allowed (${options.lines} changed lines)` }]),
    ],
  });
}

test('review order prefers logic, then survivors, planner risk and diff size; fallback shows only three reasons', t => {
  const { ledger, run } = fakeNight(t);
  const items = [fix(run.date, 1, { proof: 'type-only', risk: 'high', lines: 50 }),
    fix(run.date, 2, { caught: 8, risk: 'high', lines: 40 }),
    fix(run.date, 3, { caught: 7, risk: 'low', lines: 70 }),
    fix(run.date, 4, { caught: 7, risk: 'high', lines: 10 }),
    fix(run.date, 5, { caught: 7, risk: 'high', lines: 20 }),
    fix(run.date, 6, { caught: 7, risk: 'high', lines: 20, name: '<anonymous>' }),
    fix(run.date, 7), { ...fix(run.date, 8), status: 'dropped' as const }];
  assert.deepEqual(rankedPRs(items).map(entry => entry.pr), [5, 6, 4, 3, 2, 7, 1]);
  const historical = { ...items[3], fixChecks: undefined,
    witnessChecks: [{ name: 'mutants', ok: true, detail: '7 of 8 caught; survived: return empty string' }] };
  assert.match(rankedPRs([historical])[0].why, /1 of 8 deliberate breaks survived in the original witness check/);
  for (const item of items) ledger.save(item);
  const opening = renderReport(run, ledger).split('### Review first\n')[1].split('\n\n')[0];
  assert.deepEqual([...opening.matchAll(/PR #(\d+)/g)].map(match => Number(match[1])), [5, 6, 4]);
  assert.match(opening, /Changed logic in parseAgeHours; 1 of 8 deliberate breaks survived; high planner risk; 20 changed lines/);
  assert.match(opening, /Changed logic in times\.ts/);
});

test('Reporter sees the ranked top six and rejects a merged PR outside the shortlist', async t => {
  const { run } = fakeNight(t);
  const items = Array.from({ length: 7 }, (_, i) => fix(run.date, i + 1, { lines: i + 1 }));
  let attempts = 0;
  const result = await reporter(run, items, async (_role, _thread, input) => {
    const data = JSON.parse(input);
    assert.deepEqual(data.facts.prs.map((entry: { pr: number }) => entry.pr), [7, 6, 5, 4, 3, 2]);
    assert.match(data.facts.prs[0].why, /7 changed lines/);
    if (++attempts === 1) return JSON.stringify({ ...answer, priorities: [{ pr: 1, why: 'Review the logic.' }] });
    assert.equal(data.previousRejection, 'priorities[0].pr: choose a PR from the supplied shortlist');
    return JSON.stringify(answer);
  }, value => value, () => {});
  assert.equal(attempts, 2);
  assert.deepEqual(result, { origin: 'model', answer });
});

test('fallback gives counts and explains an early stop, outage and crashes; logic headings precede one type group', t => {
  const { ledger, run } = fakeNight(t);
  for (const item of [fix(run.date, 1), fix(run.date, 2, { rule: 'typescript:S999', message: 'Use the simpler API' }),
    fix(run.date, 3, { rule: 'typescript:S6759', proof: 'type-only' }), fix(run.date, 4, { rule: 'typescript:S99', proof: 'type-only' }),
    row(run.date, 'drop', { status: 'dropped' }), row(run.date, 'blocked', { status: 'dropped', disposition: 'blocked' })]) ledger.save(item);
  run.stop = 'Job limit reached';
  run.retries = 1;
  run.crashes = 2;
  const report = renderReport(run, ledger);
  assert.match(report, /^# 4 fixes ready for review, 1 dropped/);
  assert.match(report, /Stop reason: Job limit reached\. A service outage interrupted the run\. The worker crashed 2 times\./);
  assert.match(report, /### Nested ternaries \(S3358\)[\s\S]+### Use the simpler API \(S999\)[\s\S]+### Type-only fixes \(2\)/);
  assert.doesNotMatch(report, /### .*S6759|### .*S99\)/);
  run.stop = 'Night window ended during outage: service call failed';
  const summary = renderReport(run, ledger).split('\n').find(line => line.startsWith('Verified fixes'))!;
  assert.match(summary, /The night window ended during a service outage\./);
  assert.doesNotMatch(summary, /Stop reason:|interrupted the run/);
});

test('report timestamps use a local zone and add the date on a local day change', t => {
  const { ledger, run } = fakeNight(t);
  const zone = 'Asia/Kolkata';
  run.start = Date.parse('2026-12-20T15:38:00Z');
  run.end = Date.parse('2026-12-20T19:00:00Z');
  ledger.event(null, 'battery warning', { at: '2026-12-20T16:00:00.000Z', detail: 'Switched to battery' });
  ledger.event(null, 'battery warning', { at: '2026-12-20T18:45:00.000Z', detail: 'Switched to battery again' });
  const report = renderReport(run, ledger, zone);
  assert.match(report, /Start: Dec 20, 2026, 9:08 PM IST; end: Dec 21, 2026, 12:30 AM IST/);
  assert.match(report, /Power warning \(9:30 PM IST\)/);
  assert.match(report, /Power warning \(Dec 21, 2026, 12:15 AM IST\)/);
  assert.doesNotMatch(report, /\d{4}-\d{2}-\d{2}T/);
  assert.equal(localTime(Date.parse('2026-12-20T16:00:00Z'), run.start, zone), '9:30 PM IST');
});
