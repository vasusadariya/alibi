import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nightLimits } from '../src/config.ts';
import type { Item } from '../src/ledger.ts';
import { parseEdit, tirionOutage } from '../src/tirion.ts';
import { finishNight } from '../src/report.ts';
import { supervise } from '../src/supervisor.ts';
import { fakeItem } from './fake-item.ts';
import { day, fakeNight, finding, makeJobs } from './night-fake.ts';

const tomorrow = '2026-12-21';
const options = { hours: 6.5, maxItems: 1 };

test('usage limit clears after two hours without spending rework or recording a crash', async t => {
  const f = fakeNight(t);
  const machine = fakeItem(t);
  const control = f.control(f.run);
  const started = f.clock.now();
  const edit = machine.ops.edit;
  machine.ops.edit = async (...args) => {
    if (f.clock.now() - started < 120 * 60_000) return parseEdit(1, '{"exit_classification":"usage_limit"}', '', 'failed');
    return edit(...args);
  };
  await machine.run({ retry: control.retry, launch: control.launch });
  assert.equal(machine.saved().reworks, 0);
  assert.equal(machine.saved().status, 'merged');
  assert.equal(f.run.crashes, 0);
  assert.equal(f.run.failures, undefined);
  assert.deepEqual(f.ledger.events(day, 'outage wait').map(event => (event as { minutes: number }).minutes), [1, 5, 15, 30, 30, 30, 30]);
  assert.equal(f.run.time.outage, 141 * 60_000);
  assert.ok(f.logs.every(row => row.event !== 'outage wait' || /usage/.test(String(row.detail))));
});

test('Tirion classifies sign-in, provider and usage failures even with a partial receipt', () => {
  for (const [classification, expected] of [['sign_in_required', /sign-in/], ['provider_error', /provider/], ['rate_limit', /limit/]] as const) {
    const result = parseEdit(1, JSON.stringify({ exit_classification: classification }), '', 'failed');
    assert.match(tirionOutage(result)!, expected);
  }
  assert.match(tirionOutage(parseEdit(75, '', '', 'failed'))!, /75/);
  assert.equal(parseEdit(null, '', '', 'timed_out').timedOut, true);
});

test('the Tirion per-launch timeout brakes, not rejects, and the launch limit prevents another invocation', async t => {
  const f = fakeNight(t);
  const machine = fakeItem(t);
  const control = f.control(f.run);
  machine.ops.edit = async () => parseEdit(null, '', '', 'timed_out');
  await assert.rejects(machine.run({ retry: control.retry, launch: control.launch }), /time limit/);
  assert.equal(machine.saved().reworks, 0);
  assert.equal(f.run.edits, 1);
  f.run.edits = nightLimits.edits;
  machine.ops.edit = async () => assert.fail('120 launches already spent');
  await assert.rejects(machine.run({ retry: control.retry, launch: control.launch }), /launch limit/);
  assert.equal(machine.saved().reworks, 0);
});

test('an outage preserves the same operation, then recovers, or waits to the deadline', async t => {
  const f = fakeNight(t);
  const control = f.control(f.run);
  let calls = 0;
  const result = await control.retry('rescan', () => {
    if (++calls < 3) throw new Error('scanner unavailable');
    return 'scanned';
  });
  assert.equal(result, 'scanned');
  assert.equal(f.run.time.outage, 6 * 60_000);
  assert.equal(f.run.crashes, 0);
  const start = f.clock.now();
  f.run.deadline = start + 13 * 60_000;
  await assert.rejects(control.retry('GitHub', () => { throw new Error('offline'); }), /window ended during outage: GitHub: offline/i);
  assert.equal(f.clock.now(), f.run.deadline);
  assert.equal(f.run.time.outage + f.clock.now() - f.run.since, 19 * 60_000);
});

test('a prior terminal job can run tonight while the legacy row and prior job remain readable', async t => {
  const f = fakeNight(t, tomorrow);
  const jobs = makeJobs(f.root, [finding('a')]);
  const [job] = jobs;
  const prior: Item = { date: day, id: job.id, issueKey: 'a', status: 'merged', step: 'close', reworks: 0, plan: job.plan };
  f.ledger.save(prior);
  f.ledger.save({ ...prior, date: undefined });
  f.run.maxItems = 1;
  await f.loop({ snapshot: async () => ({ jobs, sha: 'a'.repeat(40), issues: 1 }), async execute(item) {
    assert.equal(item.date, tomorrow);
    assert.equal(item.id, job.id);
    f.ledger.save(item, { status: 'merged' });
  } }).work();
  assert.equal(f.run.jobs, 1);
  assert.equal(f.ledger.item(job.id, day)?.status, 'merged');
  assert.equal(f.ledger.item(job.id, tomorrow)?.status, 'merged');
  assert.equal(f.ledger.item(job.id)?.status, 'merged');
});

test('a later night closes an expired older job, writes its report, and starts fresh', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  f.run.active = job.id;
  f.run.phase = 'working';
  f.run.heartbeat = f.clock.now() + 20_000;
  f.ledger.saveRun(f.run);
  f.ledger.save({ date: day, id: job.id, issueKey: 'a', status: 'fixed', step: 'gate', reworks: 0, plan: job.plan });
  f.advance(10 * 3_600_000);
  const drafts: string[] = [];
  await supervise(f.ledger, tomorrow, options, { clock: f.clock, emit: () => f.emit, stop: () => false,
    async work(run) {
      assert.equal(run.date, tomorrow);
      assert.equal(run.active, undefined);
      const report = readFileSync(join(f.root, 'runs', day, 'report.md'), 'utf8');
      assert.match(report, /carried over at gate/);
      assert.match(report, /working: 0h 0m 20s/);
      run.stop = 'fake stop';
      f.ledger.saveRun(run);
      return 'stopped';
    },
    finish(run) {
      finishNight(f.root, f.ledger, run, { draft: branch => { drafts.push(branch); return undefined; },
        readPR: () => assert.fail('No attempted merge'), deleteBranch: () => assert.fail('No merge') }, f.emit, f.clock.now());
    },
  });
  assert.equal(f.ledger.item(job.id, day)?.status, 'skipped');
  assert.deepEqual(drafts, [`branch-night-${day}`, `branch-night-${tomorrow}`]);
  assert.ok(f.ledger.run(tomorrow)?.finalized);
});

test('three consecutive code failures trigger the brake; replay does not count a failure twice', async t => {
  const f = fakeNight(t);
  const machine = fakeItem(t);
  const control = f.control(f.run);
  machine.ops.validate = () => ({ name: 'Tirion diff', ok: false, detail: 'No expected diff' });
  await assert.rejects(machine.run({ boundary: control.boundary, rejected: control.rejected }), /Consecutive failure limit/);
  assert.equal(machine.saved().reworks, 2);
  assert.equal(machine.saved().outcome, 'dropped');
  assert.equal(f.run.failures?.count, 3);
  const key = f.run.failures?.last!;
  control.rejected(f.run.failures?.cause!, key);
  assert.equal(f.run.failures?.count, 3);
});

test('a legacy finding on the original day is preserved, never handed to the planner or fixer', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  f.ledger.saveNight({ date: day });
  f.ledger.save({ id: 'old-id', issueKey: 'a', status: 'merged', step: 'close', reworks: 0 });
  f.run.deadline = f.clock.now() + 30_000;
  await f.loop({ snapshot: async () => ({ jobs: [job], issues: 1, sha: 'a'.repeat(40) }),
    ask: async () => assert.fail('Legacy job was replanned'), execute: async () => assert.fail('Legacy job was replayed'),
  }).work();
  assert.equal(f.ledger.item('old-id')?.status, 'merged');
  assert.equal(f.ledger.items(day).length, 0);
});

test('the supervisor restarts up to ten times and finalizes on the next crash', async t => {
  const f = fakeNight(t);
  let launches = 0;
  await supervise(f.ledger, day, options, { clock: f.clock, emit: () => f.emit, stop: () => false,
    async work() { launches++; return 'crashed'; }, finish(run) { assert.match(run.stop!, /Crash restart limit/); },
  });
  assert.equal(launches, 11);
  assert.equal(f.logs.filter(row => row.event === 'restart').length, 10);
});
