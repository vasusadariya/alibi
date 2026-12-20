import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nightLimits } from '../src/config.ts';
import { newRun, nightOptions } from '../src/night-control.ts';
import { preview } from '../src/report.ts';
import { parseEdit } from '../src/tirion.ts';
import { fakeNight, finding, makeJobs } from './night-fake.ts';

const minute = 60_000;
const every = 15;

function pacedNight(t: Parameters<typeof fakeNight>[0], count: number) {
  const f = fakeNight(t);
  f.run.paceMs = every * minute;
  f.ledger.saveRun(f.run);
  const jobs = makeJobs(f.root, Array.from({ length: count }, (_, i) => finding(`key-${i}`, `typescript:S${i + 1}`)));
  return { ...f, jobs, snapshot: async () => ({ jobs, sha: 'a'.repeat(40), issues: count }) };
}

test('--every is optional, bounded and saved with the night', () => {
  assert.equal(nightOptions(['--every', '15']).every, 15);
  assert.equal(nightOptions([]).every, undefined);
  for (const bad of ['0', '-1', 'x', '121']) assert.throws(() => nightOptions(['--every', bad]), /Invalid night option/);
  assert.equal(newRun('2026-12-20', 0, { hours: 1, maxItems: 1, every: 15 }).paceMs, 15 * minute);
  assert.equal('paceMs' in newRun('2026-12-20', 0, { hours: 1, maxItems: 1 }), false);
});

test('jobs start at least the chosen time apart and the night still lasts its full window', async t => {
  const f = pacedNight(t, 3);
  const starts: number[] = [];
  const stop = await f.loop({ snapshot: f.snapshot, async execute(item) {
    starts.push(f.clock.now());
    f.advance(4 * minute);
    f.ledger.save(item, { status: 'merged', branchRefreshed: true });
  } }).work();
  assert.equal(stop, 'Night window ended');
  assert.equal(starts.length, 3);
  assert.deepEqual(starts.slice(1).map((at, i) => at - starts[i]), [every * minute, every * minute]);
  assert.equal(f.clock.now(), f.run.deadline);
  assert.equal(f.logs.filter(log => /Spacing jobs at least 15 minutes apart/.test(String(log.detail))).length, 2);
  assert.ok(f.run.time.idle > f.run.time.working, 'waiting is never reported as work');
});

test('a slow job is not followed by an extra wait', async t => {
  const f = pacedNight(t, 2);
  const starts: number[] = [];
  f.run.maxItems = 2;
  await f.loop({ snapshot: f.snapshot, async execute(item) {
    starts.push(f.clock.now());
    f.advance(20 * minute);
    f.ledger.save(item, { status: 'merged', branchRefreshed: true });
  } }).work();
  assert.equal(starts[1] - starts[0], 20 * minute);
});

test('a second pass is spaced too, and a restart continues the same wait', async t => {
  const f = pacedNight(t, 1);
  const starts: [string, number][] = [];
  const ports = { snapshot: f.snapshot, async execute(item: { id: string }) {
    starts.push([item.id, f.clock.now()]);
    f.ledger.save(f.ledger.item(item.id, f.run.date)!, { status: 'dropped', reason: 'weak test' });
  } };
  let ticks = 0;
  const crash = { now: f.clock.now, sleep: async (ms: number) => { if (++ticks === 8) throw new Error('killed'); await f.clock.sleep(ms); } };
  const { NightControl } = await import('../src/night-control.ts');
  const { NightLoop } = await import('../src/night-loop.ts');
  const ask = async (_role: string, _thread: string, input: string) => JSON.stringify(
    (JSON.parse(input) as { itemId: string }[]).map(job => ({ itemId: job.itemId, risk: 'low', value: 'low', preserve: 'Keep outputs.' })));
  await assert.rejects(new NightLoop(new NightControl(f.ledger, f.run, crash, f.emit, () => false), { ...ports, ask }).work(), /killed/);
  const saved = f.ledger.run(f.run.date)!;
  assert.equal(saved.phase, 'idle');
  const until = saved.idleUntil;
  f.advance(minute);
  await new NightLoop(new NightControl(f.ledger, saved, f.clock, f.emit, () => false), { ...ports, ask }).work();
  assert.equal(starts.length, 2);
  assert.match(starts[1][0], /-retry$/);
  assert.equal(starts[1][1], until);
  assert.equal(starts[1][1] - starts[0][1], every * minute);
});

test('an unfinished Tirion run still reports its reason and requests', t => {
  const usage = { turn: { provider_request_attempts: 41 } };
  const stopped = parseEdit(1, JSON.stringify({ exit_classification: 'incomplete', stop_reason: 'max_steps', usage }), '', 'failed');
  assert.deepEqual([stopped.error, stopped.requests, stopped.receipt], ['stopped: max_steps', 41, undefined]);
  assert.equal(parseEdit(0, JSON.stringify({ stop_reason: 'end_turn' }), '', 'completed').error, undefined);
  assert.equal(nightLimits.editSeconds, 300);
  const { root, ledger, run } = fakeNight(t);
  ledger.saveRun({ ...run, paceMs: every * minute, end: run.start + 1000, finalized: true });
  ledger.event('job', 'Tirion result', stopped);
  const text = preview(root, run.date, ledger);
  assert.match(text, /recorded model requests: 41/);
  assert.match(text, /spaced at least 15 minutes apart/);
});
