import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { childEnv, nightLimits } from '../src/config.ts';
import type { Item } from '../src/ledger.ts';
import { brake, nightOptions } from '../src/night-control.ts';
import { Machine } from '../src/machine.ts';
import { itemBranch } from '../src/model.ts';
import { fakeItem } from './fake-item.ts';
import { runOne } from '../src/workflow.ts';
import { join } from 'node:path';
import { answer, day, fakeNight, finding, makeJobs, source } from './night-fake.ts';

const sha = 'a'.repeat(40);
const stopFrom = (message: string) => new RegExp(message, 'i');

for (const [field, value, expected] of [
  ['jobs', 80, 'job limit'], ['edits', 200, 'launch limit'],
] as const) {
  test(`brake: ${field}`, async t => {
    const f = fakeNight(t);
    Object.assign(f.run, { [field]: value });
    const reason = await f.loop({ snapshot: async () => assert.fail('Braked before scanning') }).work();
    assert.match(reason, stopFrom(expected));
  });
}

test('STOP and the deadline prevent claiming a new job', async t => {
  const f = fakeNight(t);
  assert.match(await f.loop({}, f.run, () => true).work(), /\.alibi\/STOP/);
  f.advance(f.run.deadline - f.clock.now());
  assert.match(await f.loop().work(), /window ended/);
  f.run.active = 'job';
  assert.doesNotThrow(() => brake(f.run, f.clock.now(), false));
  f.advance(nightLimits.graceMs);
  assert.throws(() => brake(f.run, f.clock.now(), false), /grace/);
});

test('an active job may complete after the deadline but the next is not started', async t => {
  const f = fakeNight(t);
  const jobs = makeJobs(f.root, [finding('a'), finding('b', 'typescript:S2')]);
  const starts: string[] = [];
  const reason = await f.loop({ snapshot: async () => ({ jobs, sha, issues: 2 }),
    async execute(item, controls) {
      starts.push(item.id);
      f.advance(f.run.deadline - f.clock.now() + 60_000);
      controls.boundary!();
      f.ledger.save(item, { status: 'merged' });
    },
  }).work();
  assert.match(reason, /window ended/);
  assert.equal(starts.length, 1);
  assert.equal(f.run.queue.length, 1);
});

test('idle wakes every 15 minutes, forces an honest rescan and is never counted as work', async t => {
  const f = fakeNight(t);
  f.run.baseline = sha;
  f.run.deadline = f.clock.now() + 31 * 60_000;
  const modes: string[] = [];
  await f.loop({ snapshot: async mode => { modes.push(mode); return { jobs: [], sha, issues: 0 }; } }).work();
  assert.deepEqual(modes, ['current', 'list', 'list']);
  assert.equal(f.logs.filter(row => row.event === 'idle').length, 3);
  assert.equal(f.run.time.working, 0);
  assert.equal(f.run.time.idle, 31 * 60_000);
});

test('only newly discovered jobs are planned; queued jobs refresh moved source and skip vanished findings', async t => {
  const f = fakeNight(t);
  let issues = [finding('first'), finding('moved', 'typescript:S2'), finding('vanished', 'typescript:S3')];
  let text = source;
  const plans: string[][] = [];
  const executed: Item[] = [];
  f.run.maxItems = 3;
  const reason = await f.loop({
    snapshot: async () => ({ jobs: makeJobs(f.root, issues, text), sha, issues: issues.length }),
    async ask(_role, _thread, input) {
      const jobs = JSON.parse(input) as { itemId: string; findings: { key: string }[] }[];
      plans.push(jobs.map(job => job.findings[0].key).sort());
      return JSON.stringify(jobs.map(job => ({ ...answer(job.itemId),
        value: ({ first: 'high', moved: 'medium', vanished: 'low' } as Record<string, string>)[job.findings[0].key] ?? 'medium' })));
    },
    async execute(item) {
      executed.push(item);
      f.ledger.save(item, { status: 'merged' });
      if (item.issueKey === 'first') {
        issues = [finding('moved', 'typescript:S2', 5), finding('new', 'typescript:S4', 5)];
        text = '\n\n\n' + source.replace('x < 5', 'x < 7');
      }
    },
  }).work();
  assert.match(reason, /job limit/i);
  assert.deepEqual(plans, [['first', 'moved', 'vanished'], ['new']]);
  assert.deepEqual(executed.map(item => item.issueKey), ['first', 'moved', 'new']);
  assert.equal(executed[1].plan?.line, 5);
  assert.equal(f.ledger.byIssue('vanished', day)?.reason, 'resolved by another fix');
});

test('restart keeps a saved queue and resumes the active job ahead of newly discovered ones', async t => {
  const f = fakeNight(t);
  const jobs = makeJobs(f.root, [finding('a'), finding('b', 'typescript:S2')]);
  const snapshot = async () => ({ jobs, sha, issues: 2 });
  f.run.maxItems = 2;
  await assert.rejects(f.loop({ snapshot, execute: async () => { throw new Error('worker crashed'); } }).work(), /crashed/);
  const saved = f.ledger.run(day)!;
  const expected = [saved.active, ...saved.queue];
  const ran: string[] = [];
  await f.loop({ snapshot, ask: async () => assert.fail('Saved queue must not be replanned'), async execute(item) {
    ran.push(item.id);
    f.ledger.save(item, { status: 'merged' });
  } }, saved).work();
  assert.deepEqual(ran, expected);
});

test('a process killed during planning resumes the persisted planning batch', async t => {
  const f = fakeNight(t);
  const fixture = fileURLToPath(new URL('./night-crash-fixture.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['--experimental-strip-types', fixture, day], {
    cwd: f.root, env: childEnv(), timeout: 15_000, encoding: 'utf8',
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const saved = f.ledger.run(day)!;
  const batch = saved.batch!;
  assert.equal(batch.jobs.length, 1);
  const jobs = makeJobs(f.root, [finding('a')]);
  saved.maxItems = 1;
  await f.loop({ snapshot: async () => ({ jobs, sha, issues: 1 }), async ask(_role, thread) {
    assert.equal(thread, `${day}:plan:${batch.id}:batch:0:1`);
    return JSON.stringify([answer(jobs[0].id)]);
  } }, saved).work();
  assert.equal(f.ledger.item(jobs[0].id, day)?.status, 'merged');
});

test('a killed second pass reconciles its own merge without touching the first draft', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  f.ledger.save({ date: day, id: job.id, issueKey: 'a', status: 'dropped', step: 'close', reworks: 2,
    pr: 1, reason: 'Gate rejected', plan: job.plan });
  const fixture = fileURLToPath(new URL('./night-crash-fixture.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['--experimental-strip-types', fixture, day, 'second-pass'], {
    cwd: f.root, env: childEnv(), timeout: 15_000, encoding: 'utf8',
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const saved = f.ledger.run(day)!;
  assert.equal(saved.active, `${job.id}-retry`);
  const retry = f.ledger.item(saved.active!, day)!;
  assert.equal(retry.priorReason, 'Gate rejected');
  assert.equal(retry.base, sha);
  assert.equal(itemBranch(retry.plan!, day), `alibi/${day}-${job.id}-retry`);
  const fixtureItem = fakeItem(t);
  fixtureItem.ops.open = () => assert.fail('Do not open another PR');
  fixtureItem.ops.merge = () => assert.fail('Do not merge again');
  fixtureItem.ops.pr = number => {
    assert.equal(number, 2);
    return { ...fixtureItem.pr, number, state: 'MERGED', isDraft: false, headRefName: itemBranch(retry.plan!, day) };
  };
  saved.deadline = f.clock.now() + 30_000;
  await f.loop({ snapshot: async () => ({ jobs: [job], sha, issues: 1 }),
    execute: (item, controls) => runOne(join(f.root, 'retry-omega.sqlite'),
      new Machine(f.ledger, fixtureItem.ops, item, `branch-night-${day}`, f.emit, undefined, controls)),
  }, saved).work();
  assert.equal(f.ledger.item(retry.id, day)?.status, 'merged');
  assert.equal(f.ledger.item(job.id, day)?.pr, 1);
  assert.equal(f.ledger.item(job.id, day)?.status, 'dropped');
  assert.equal(f.ledger.items(day).length, 2);
});

test('a second pass that exhausts its reworks is not started again that night', async t => {
  const f = fakeNight(t);
  const rejected = fakeItem(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  const started: string[] = [];
  rejected.ops.gate = async item => {
    rejected.calls.gates++;
    return { ok: false, sha: item.fixSha!, analysisId: 'rejected', detail: 'Gate rejected' };
  };
  f.run.deadline = f.clock.now() + 31 * 60_000;
  await f.loop({ snapshot: async () => ({ jobs: [job], sha, issues: 1 }),
    ask: async (_role, _thread, input) => _role === 'verifier' ? '' : JSON.stringify([answer(JSON.parse(input)[0].itemId)]),
    execute(item, controls) {
      started.push(item.id);
      rejected.pr.headRefName = itemBranch(item.plan!, day);
      return runOne(join(f.root, 'omega.sqlite'), new Machine(f.ledger, rejected.ops, item, rejected.pr.baseRefName, f.emit, undefined, controls));
    },
  }).work();
  assert.deepEqual(started, [job.id, `${job.id}-retry`]);
  assert.equal(rejected.calls.gates, 6);
  assert.deepEqual(rejected.calls.merges, []);
  assert.equal(f.ledger.items(day).length, 2);
  const retry = f.ledger.item(`${job.id}-retry`, day)!;
  assert.equal(retry.status, 'dropped');
  assert.equal(retry.reworks, 2);
  assert.equal(retry.reason, 'Gate rejected');
  assert.ok(f.logs.filter(row => row.event === 'idle').length > 1);
});

test('night option overrides accept both options without changing their defaults', () => {
  assert.deepEqual(nightOptions([]), { hours: 6.5, maxItems: 80 });
  assert.deepEqual(nightOptions(['--hours', '0.5', '--max-items', '2']), { hours: 0.5, maxItems: 2 });
  for (const args of [['--hours'], ['--hours', 'NaN'], ['--max-items', '1.5'], ['--hours', '1', '--hours', '2']]) {
    assert.throws(() => nightOptions(args), /Invalid/);
  }
});
