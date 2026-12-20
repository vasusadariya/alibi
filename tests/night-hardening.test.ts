import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { orderJobs, plannerSourceLimit } from '../src/crew.ts';
import { NightControl } from '../src/night-control.ts';
import { parsePower, requireAC } from '../src/power.ts';
import { finishOffline, renderReport } from '../src/report.ts';
import { refusalFromLine } from '../src/tirion-refusal.ts';
import { parseEdit, permissionRefused, prompt } from '../src/tirion.ts';
import { coveredFunction, Verification } from '../src/verification.ts';
import type { Checks } from '../src/checks.ts';
import type { Trees } from '../src/git.ts';
import { guardFinalDiff } from '../src/guard.ts';
import { witnessPath } from '../src/model.ts';
import { answer, fakeNight, finding, makeJobs, source } from './night-fake.ts';

test('wait overshoot is recorded separately and the service is retried immediately', async t => {
  const f = fakeNight(t);
  const start = f.clock.now();
  let sleeps = 0;
  const clock = { now: f.clock.now, sleep: async (ms: number) => f.advance(ms + (++sleeps === 1 ? 121_000 : 0)) };
  const control = new NightControl(f.ledger, f.run, clock, f.emit, () => false);
  control.phase('working');
  let calls = 0;
  await control.retry('GitHub', () => { if (++calls === 1) throw new Error('offline'); });
  assert.equal(calls, 2);
  assert.equal(f.clock.now(), start + 136_000);
  assert.equal(f.run.time.outage, 15_000);
  assert.equal(f.run.time.working, 0);
  assert.equal(f.run.time.idle, 0);
  assert.equal(f.run.suspended, 121_000);
  assert.deepEqual(f.ledger.events(f.run.date, 'machine asleep or suspended'), [{
    start: new Date(start + 15_000).toISOString(), end: new Date(start + 136_000).toISOString(), ms: 121_000,
  }]);
  assert.match(renderReport(f.run, f.ledger), /machine asleep or suspended: 0h 2m 1s/);
});

test('battery startup refusal and transition warning include charge without duplicate warnings', t => {
  const f = fakeNight(t);
  const battery = parsePower("Now drawing from 'Battery Power'\n -InternalBattery-0 38%; discharging; (present: true)");
  const ac = parsePower("Now drawing from 'AC Power'\n -InternalBattery-0 100%; charged");
  assert.deepEqual(battery, { source: 'battery', charge: 38 });
  assert.throws(() => requireAC(battery), /battery.*lid open/);
  assert.doesNotThrow(() => requireAC(ac));
  const control = f.control(f.run);
  for (const sample of [ac, battery, battery, ac, battery]) control.checkPower(sample);
  assert.equal(f.ledger.events(f.run.date, 'battery warning').length, 2);
  assert.match(renderReport(f.run, f.ledger), /Mac switched to battery \(38%\)/);
});

test('a 196-line witness and a 20-line fix fit their independent limits', () => {
  const diff = (path: string, lines: number) => ({ paths: [path], added: [], lines, unsafeMode: false });
  const [source, witness] = ['src/file.ts', 'tests/witness.ts'];
  const verify = (fix: number, pin: number) => guardFinalDiff([source, witness], path => diff(path, path === source ? fix : pin), source, witness);
  assert.deepEqual(verify(20, 196).map(check => check.ok), [true, true]);
  assert.deepEqual(verify(201, 20).map(check => check.ok), [false, true]);
  assert.deepEqual(verify(20, 201).map(check => check.ok), [true, false]);
});

test('LCOV hits must be in the flagged range and the real file', () => {
  const range = { start: 2, end: 4 };
  assert.equal(coveredFunction('SF:copy.ts\nDA:3,1\nend_of_record\nSF:file.ts\nDA:1,3\nDA:3,0\n', '/work', 'file.ts', range), false);
  assert.equal(coveredFunction('SF:/work/file.ts\nDA:3,2\nend_of_record\n', '/work', 'file.ts', range), true);
  assert.equal(coveredFunction('SF:file.ts\nFN:2,foo\nFNDA:0,foo\nDA:2,1\n', '/work', 'file.ts', { ...range, declaration: 2 }, 'foo'), false);
});

test('prove checks the existing suite coverage and rejects a VM witness before running tests', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  let calls = 0;
  const runner = {
    typecheck(_root: string, witness?: string) {
      assert.equal(witness, witnessPath(job.plan!));
      return { ok: false, name: 'typecheck', detail: 'TS2322: wrong type', witnessDiagnostic: true as const };
    },
    async tests(_root: string, witness?: string, lcov?: string) {
    calls++;
    assert.equal(witness, undefined);
    writeFileSync(lcov!, 'SF:copy.ts\nDA:2,4\nend_of_record\n');
    return { ok: true, name: 'tests', detail: 'passed' };
  } } as Checks;
  const verifier = new Verification({} as Trees, runner);
  const checks = await verifier.prove(f.root, 'base', job.plan!);
  assert.equal(checks.at(-1)?.name, 'real source coverage');
  assert.equal(checks.at(-1)?.ok, false);
  const witness = witnessPath(job.plan!);
  mkdirSync(join(f.root, 'tests'));
  writeFileSync(join(f.root, witness), "import vm from 'node:vm'; vm.runInNewContext('copied source');");
  assert.equal((await verifier.prove(f.root, 'base', job.plan!, witness))[0].name, 'real source');
  writeFileSync(join(f.root, witness), 'const copied = (x: number) => { if (x > 0 && x < 5) return 1; return x === 0 ? 2 : 3; };');
  assert.equal((await verifier.prove(f.root, 'base', job.plan!, witness))[0].name, 'real source');
  writeFileSync(join(f.root, witness), 'const witness = true;');
  assert.deepEqual((await verifier.prove(f.root, 'base', job.plan!, witness)).map(check => check.name), ['typecheck']);
  assert.equal(calls, 1);
});

test('permission diagnostics preserve only allowlisted fields and the prompt avoids dependencies', t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  const line = JSON.stringify({ type: 'approval_denied', data: { tool_name: 'read_slice', path: 'node_modules/private-canary/index.js', reason: 'secret-canary' } });
  const refusal = refusalFromLine(line, f.root);
  assert.deepEqual(refusal, { tool: 'read_slice', path: 'node_modules/[dependency]' });
  assert.doesNotMatch(JSON.stringify(refusal), /canary/);
  assert.ok(permissionRefused(parseEdit(1, JSON.stringify({ alibi_refusal: refusal }), '', 'failed')));
  assert.match(prompt('pin', job.plan!), /read only files inside this folder and do not open node_modules/i);
  assert.match(prompt('pin', job.plan!), /private functions through exported callers/i);
});

test('planner caps excerpts and batches, preserves valid ratings and sorts across batches', async t => {
  const f = fakeNight(t);
  const text = `const unrelated = 'do not send this';\n${source.replace('if (x', `/* ${'x'.repeat(5000)} */\n  if (x`)}`;
  const jobs = makeJobs(f.root, Array.from({ length: 16 }, (_, index) => finding(String(index), `typescript:S${index}`, 4)), text);
  const asks: string[][] = [];
  const plan = await orderJobs(jobs, async (_role, _thread, input) => {
    const entries = JSON.parse(input.split('\nJobs: ').at(-1)!) as { itemId: string; source: string }[];
    asks.push(entries.map(row => row.itemId));
    assert.ok(entries.every(row => row.source.length <= plannerSourceLimit && !row.source.includes('unrelated')));
    return JSON.stringify(entries.flatMap(row => row.itemId === jobs[0].id ? [] : [{ ...answer(row.itemId),
      value: row.itemId === jobs[15].id ? 'high' : 'low' }]));
  }, 'test', value => value, f.emit);
  assert.deepEqual(asks.map(batch => batch.length), [15, 1, 1]);
  assert.equal(plan[0].itemId, jobs[15].id);
  assert.equal(plan[1].origin, 'fallback');
  assert.equal(plan[1].itemId, jobs[0].id);
  assert.equal(plan.filter(entry => entry.origin === 'model').length, 15);
});

test('finish only appends the PR link and timestamp, and leaves historical events untouched', t => {
  const f = fakeNight(t);
  const { root, ledger, run } = f;
  run.finalized = true;
  run.end = run.start + 123_000;
  run.draftNote = 'Draft PR unavailable: offline';
  ledger.saveRun(run);
  const folder = join(root, 'runs', run.date);
  mkdirSync(folder, { recursive: true });
  const report = join(folder, 'report.md');
  const log = join(folder, 'run.jsonl');
  const original = 'historical report\n- working: 10s; idle: 4s; outage wait: 109s\n';
  writeFileSync(report, original);
  writeFileSync(log, '{"event":"night end"}\n');
  let calls = 0;
  const open = (branch: string) => { assert.equal(branch, `branch-night-${run.date}`); calls++; return 'https://example.test/pr/1'; };
  assert.equal(finishOffline(root, ledger, run.date, open, f.clock.now()), 'https://example.test/pr/1');
  const updated = readFileSync(report, 'utf8');
  assert.ok(updated.startsWith(original));
  assert.match(updated, /Draft PR:.*example\.test\/pr\/1.*\n\*\*Finished:.*\b(?:AM|PM)\b/);
  assert.doesNotMatch(updated.slice(original.length), /\d{4}-\d{2}-\d{2}T/);
  finishOffline(root, ledger, run.date, open, f.clock.now() + 2000);
  assert.equal(readFileSync(report, 'utf8'), updated);
  assert.equal(readFileSync(log, 'utf8'), '{"event":"night end"}\n');
  assert.equal(calls, 1);
  assert.deepEqual(ledger.run(run.date)?.time, run.time);
});
