import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemBranch, nightBranch } from '../src/model.ts';
import { deleteJobBranch, push } from '../src/git.ts';
import { Halt } from '../src/service.ts';
import { supervise } from '../src/supervisor.ts';
import { parseEdit } from '../src/tirion.ts';
import { fakeItem } from './fake-item.ts';
import { day, fakeNight, finding, makeJobs } from './night-fake.ts';

const sha = 'a'.repeat(40);
const modelJobs = (root: string, count: number) => makeJobs(root,
  Array.from({ length: count }, (_, index) => finding(`key-${index}`, `typescript:S${index}`)));

for (const baselinePasses of [true, false]) {
  test(`five same-cause drops recheck baseline (${baselinePasses ? 'pass' : 'fail'})`, async t => {
    const f = fakeNight(t);
    const jobs = modelJobs(f.root, 6);
    let executed = 0;
    let checked = 0;
    f.run.maxItems = 6;
    const stop = await f.loop({
      snapshot: async () => ({ sha, issues: jobs.length, jobs }),
      async execute(item) {
        executed++;
        f.ledger.save(item, { status: 'dropped', failureCause: 'same cause' });
      },
      async baseline() {
        checked++;
        assert.equal(executed, 5);
        if (!baselinePasses) throw new Halt('Night branch baseline failed: typecheck');
      },
    }).work();
    assert.equal(checked, 1);
    assert.equal(executed, baselinePasses ? 6 : 5);
    assert.match(stop, baselinePasses ? /Job limit/ : /baseline failed: typecheck/);
    assert.equal(f.logs.some(log => log.event === 'baseline recovered'), baselinePasses);
    if (baselinePasses) assert.equal(f.run.failures?.count, 1);
  });
}

test('ambiguous Tirion failure probes health, and an auth path in stderr is not a classification', async t => {
  const f = fakeItem(t);
  const original = f.ops.edit;
  let probes = 0;
  f.ops.tirionHealth = async () => { probes++; return true; };
  f.ops.edit = async (...args) => f.saved().reworks === 0
    ? parseEdit(1, '{}', 'Failed while editing src/lib/auth.ts', 'failed') : original(...args);
  await f.run();
  assert.equal(probes, 1);
  assert.equal(f.saved().reworks, 1);
  assert.equal(f.saved().status, 'merged');
});

test('a Tirion timeout spends one rework and the job can still merge', async t => {
  const f = fakeItem(t);
  const original = f.ops.edit;
  f.ops.tirionHealth = async () => assert.fail('Timeout must not trigger a probe');
  f.ops.edit = async (...args) => f.saved().reworks === 0
    ? parseEdit(143, '{}', '', 'failed', true) : original(...args);
  await f.run();
  assert.equal(f.saved().reworks, 1);
  assert.equal(f.saved().status, 'merged');
});

test('unknown Tirion exit with an unhealthy probe is retried as an outage', async t => {
  const f = fakeNight(t);
  const machine = fakeItem(t);
  const original = machine.ops.edit;
  let launches = 0;
  machine.ops.tirionHealth = async () => false;
  machine.ops.edit = async (...args) => ++launches === 1 ? parseEdit(1, '', '', 'failed') : original(...args);
  await machine.run({ retry: f.control(f.run).retry });
  assert.equal(machine.saved().reworks, 0);
  assert.equal(f.run.retries, 1);
});

test('a Tirion permission denial is a failed attempt even with an outage classification', async t => {
  const f = fakeItem(t);
  const original = f.ops.edit;
  f.ops.tirionHealth = async () => assert.fail('Permission refusal does not need a probe');
  f.ops.edit = async (...args) => f.saved().reworks === 0
    ? parseEdit(1, '{"exit_classification":"provider_error","permissions":{"denied":1}}', '', 'failed') : original(...args);
  await f.run();
  assert.equal(f.saved().reworks, 1);
  assert.equal(f.saved().reason, 'Tirion permission refused');
});

for (const service of ['GitHub', 'SonarQube']) {
  test(`${service} retries at 1, 5 and 15 minutes, and blocks just the job when healthy`, async t => {
    const f = fakeNight(t);
    const jobs = modelJobs(f.root, 2);
    f.run.maxItems = 2;
    let probes = 0;
    let steps = 0;
    let executions = 0;
    await f.loop({ snapshot: async () => ({ sha, issues: jobs.length, jobs }), async execute(item, controls) {
      if (++executions === 1) {
        await controls.retry!(service, () => { steps++; throw new Error('step broken'); }, () => { probes++; return true; });
      }
      f.ledger.save(item, { status: 'merged' });
    } }).work();
    assert.equal(steps, 4);
    assert.equal(probes, 1);
    assert.equal(executions, 2);
    const blocked = f.ledger.items(day).find(item => item.disposition === 'blocked');
    assert.match(blocked?.reason ?? '', /step broken/);
    assert.deepEqual(f.ledger.events(day, 'outage wait').map(event => (event as { minutes: number }).minutes), [1, 5, 15]);
  });
}

test('an unhealthy service check leaves the operation waiting, not blocked', async t => {
  const f = fakeNight(t);
  f.run.active = 'job';
  let calls = 0;
  assert.equal(await f.control(f.run).retry('scan', () => {
    if (++calls < 5) throw new Error('offline');
    return 'recovered';
  }, () => false), 'recovered');
  assert.equal(f.run.retries, 4);
  assert.equal(f.run.time.outage, 51 * 60_000);
});

for (const move of ['head', 'closed'] as const) {
  test(`a ${move} PR drops its job without stopping the queue`, async t => {
    const f = fakeNight(t);
    const item = fakeItem(t);
    const jobs = modelJobs(f.root, 2);
    f.run.maxItems = 2;
    if (move === 'head') item.pr.headRefOid = 'b'.repeat(40);
    else item.pr.state = 'CLOSED';
    let calls = 0;
    await f.loop({ snapshot: async () => ({ sha, issues: jobs.length, jobs }), async execute(job) {
      if (++calls === 1) await item.run();
      f.ledger.save(job, { status: 'merged' });
    } }).work();
    assert.equal(calls, 2);
    assert.equal(item.calls.merges.length, 0);
    assert.match(f.ledger.items(day).find(job => job.status === 'dropped')?.reason ?? '', /head moved or PR closed/);
  });
}

test('finished same-day runs get distinct run IDs, event namespaces and safe refs', async t => {
  const f = fakeNight(t);
  f.run.finalized = true;
  f.ledger.saveRun(f.run);
  const dates: string[] = [];
  for (const suffix of [2, 3]) {
    await supervise(f.ledger, day, { hours: 1, maxItems: 1 }, { clock: f.clock, emit: () => f.emit, stop: () => false,
      async work(run) {
        dates.push(run.date);
        run.stop = 'test stop';
        f.ledger.saveRun(run);
        return 'stopped';
      }, finish(run) { run.finalized = true; f.ledger.saveRun(run); },
    });
    assert.equal(dates.at(-1), `${day}-${suffix}`);
  }
  const id = dates[0];
  const [job] = modelJobs(f.root, 1);
  const head = itemBranch(job.plan!, id);
  assert.equal(head, `alibi/${id}-${job.id}`);
  assert.equal(nightBranch(id), `branch-night-${id}`);
  const git = () => '';
  assert.doesNotThrow(() => push('/fake', sha, nightBranch(id), git));
  assert.equal(deleteJobBranch('/fake', head, sha, git), true);
  assert.throws(() => push('/fake', sha, `branch-night-${day}-1`, git), /Unsafe/);
  assert.equal(f.ledger.events(id, 'night start').length, 1);
});
