import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { auditSteps, runDrill, writeDrill } from '../src/drill.ts';
import { killOwned, launchDrillSession, NotReady, parseProcessTable, processes, type ProcessRow } from '../src/drill-process.ts';
import { itemBranch, nightBranch, type PR } from '../src/model.ts';
import { fakeNight, finding, makeJobs } from './night-fake.ts';

test('ps parses process identities and fails closed on malformed rows, including in long output', () => {
  const prefix = '  123\t45 123 Fri Dec  4 09:08:07 2026 Ss+ ';
  assert.deepEqual(parseProcessTable(`${prefix}node /alibi/worker.ts  two args\n4 1 4 Fri Dec 4 09:08:00 2026 Z+ <defunct>\n`).get(123),
    { pid: 123, parent: 45, group: 123, start: 'Fri Dec  4 09:08:07 2026', state: 'Ss+', command: 'node /alibi/worker.ts  two args' });
  assert.equal(parseProcessTable('4 1 4 Fri Dec 4 09:08:00 2026 Z+ <defunct>').size, 0);
  const long = ' '.repeat(200_000);
  const command = `node /alibi/worker.ts ${'a'.repeat(200_000)}`;
  assert.equal(parseProcessTable(`${prefix}${long}${command}`).get(123)?.command, command);
  for (const malformed of ['', '123 45', prefix.trimEnd(), `${prefix.replace('09:08:07', 'bad')}node`,
    `${prefix}${long}`, `${'9'.repeat(200_000)} broken`]) {
    assert.throws(() => parseProcessTable(`${prefix}node\n${malformed}\nbad row`), /refusing to signal/);
    assert.throws(() => parseProcessTable(malformed), /refusing to signal/);
  }
});

// Every fixture command line names its own temporary folder, so this cannot match anything else.
function cleanUp(t: TestContext, root: string): void {
  t.after(() => {
    for (const row of processes().values()) {
      if (!row.command.includes(`${root}/`)) continue;
      try { process.kill(row.pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
  });
}

for (const branchState of ['merged', 'not merged']) {
  test(`drill SIGKILLs its real child groups and audits recovery from ${branchState}`, { timeout: 20_000 }, async t => {
    const f = fakeNight(t);
    const id = 'abcdef0123456789';
    const plan = { ...makeJobs(f.root, [finding('key')])[0].plan!, itemId: id };
    const date = f.run.date;
    const base = 'a'.repeat(40), head = 'b'.repeat(40), squash = 'c'.repeat(40);
    f.ledger.save({ date, id, plan, issueKey: 'key', status: 'claimed', step: 'prepare', reworks: 0, pr: 7, base, gatedSha: head });
    const entry = fileURLToPath(new URL('./drill-fixture.ts', import.meta.url));
    for (const name of ['supervisor', 'worker', 'tirion', 'test', 'leaf']) symlinkSync(entry, join(f.root, `${name}.ts`));
    const files = { supervisor: join(f.root, 'supervisor.ts'), worker: join(f.root, 'worker.ts'),
      tirion: join(f.root, 'tirion.ts'), test: join(f.root, 'test.ts') };
    const unrelated = spawn(process.execPath, ['--experimental-strip-types', join(f.root, 'leaf.ts'), 'leaf', f.root, date], { stdio: 'ignore', detached: true });
    t.after(() => { unrelated.kill('SIGKILL'); });
    cleanUp(t, f.root);
    const log = join(f.root, 'run.jsonl');
    writeFileSync(log, 'immutable\n');
    const view = (): PR => ({ number: 7, url: 'https://example.test/pull/7', headRefOid: head,
      headRefName: itemBranch(plan, date), baseRefName: nightBranch(date), isDraft: false, isCrossRepository: false,
      state: existsSync(join(f.root, 'fake-merged')) ? 'MERGED' : 'OPEN' });
    const deadline = Date.now() + 10_000;
    const ports = {
      run: () => f.ledger.run(date), history: (after?: number) => f.ledger.history(date, after), items: () => f.ledger.items(date),
      launch: (point?: string) => launchDrillSession(f.root, f.root, files,
        ['--experimental-strip-types', files.supervisor, 'supervisor', f.root, date, branchState, point ?? 'finish'],
        process.env, error => assert.fail(error.message)),
      main: () => base, view, jobPRs: () => [view()], mergeCommit: () => squash,
      nightCommits: () => [{ sha: squash, parents: [{ sha: base }] }], stop: () => Date.now() > deadline, restartMs: 10,
    };
    const result = await runDrill(date, base, ports);
    assert.deepEqual(result.checks.filter(check => !check.ok), []);
    assert.equal(result.kills[2].merge, branchState);
    assert.match(result.kills[0].running!, /supervisor, worker, Tirion, tests/);
    assert.match(result.checks.find(check => check.name === 'Interrupted steps identified')!.detail, /replayed after recovery/);
    assert.equal(unrelated.exitCode, null);
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
    const report = readFileSync(writeDrill(f.root, date, result, value => value), 'utf8');
    assert.match(report, /PASS.*exactly one squash commit/i);
    assert.equal(readFileSync(log, 'utf8'), 'immutable\n');
    const missed = await runDrill(date, base, { ...ports, launch: () => ({ alive: () => false, kill: async () => undefined }) });
    assert.deepEqual(missed.checks.slice(0, 3).map(({ ok, detail }) => [ok, detail]),
      Array.from({ length: 3 }, () => [false, 'not reached']));
  });
}

test('the kill list refuses a changed process start time before signalling', () => {
  const row: ProcessRow = { pid: process.pid, parent: process.ppid, group: process.pid, start: 'first', state: 'R', command: 'fake' };
  const list = { supervisor: row, groups: [], members: [], supervisorChildren: [] };
  // Never use a real PID for the deliberately mismatched signal target.
  assert.throws(() => killOwned(list, { ...list, supervisor: { ...row, pid: 2147483647, start: 'second' } }), /identities changed/);
});

test('a detached child that never registers fails the checkpoint and the shutdown without any signal', { timeout: 20_000 }, async t => {
  const f = fakeNight(t);
  const entry = fileURLToPath(new URL('./drill-fixture.ts', import.meta.url));
  for (const name of ['supervisor', 'worker', 'tirion', 'test', 'leaf']) symlinkSync(entry, join(f.root, `${name}.ts`));
  const files = { supervisor: join(f.root, 'supervisor.ts'), worker: join(f.root, 'worker.ts'),
    tirion: join(f.root, 'tirion.ts'), test: join(f.root, 'test.ts') };
  cleanUp(t, f.root);
  const settle = 600;
  const session = launchDrillSession(f.root, f.root, files,
    ['--experimental-strip-types', files.supervisor, 'supervisor', f.root, f.run.date, 'merged', 'unregistered'],
    process.env, error => assert.fail(error.message), settle);
  const marker = () => f.ledger.history(f.run.date).find(event => event.name === 'intent');
  for (let i = 0; i < 400 && !marker(); i++) await delay(20);
  const worker = Number(marker()!.data.pid);
  const ours = () => [...processes().values()].filter(row => row.command.includes(`${f.root}/`)).length;
  for (let i = 0; i < 100 && ours() < 3; i++) await delay(20);
  assert.equal(ours(), 3);
  const began = Date.now();
  assert.equal(await session.kill('Tirion edit', worker), undefined, 'the first look only waits');
  const poll = async () => { for (;;) { await session.kill('Tirion edit', worker); await delay(20); } };
  await assert.rejects(poll, /Unregistered detached child.*unchanged for 0\.6 seconds/);
  assert.ok(Date.now() - began >= settle);
  await assert.rejects(session.kill(), /Unregistered detached child.*unchanged/);
  assert.equal(ours(), 3, 'nothing was signalled');
  assert.equal(session.alive(), true);
});

test('a failed shutdown says what may still be running and how to stop it', async t => {
  const f = fakeNight(t);
  const sha = 'a'.repeat(40);
  const result = await runDrill(f.run.date, sha, {
    run: () => undefined, items: () => [], main: () => sha, view: () => assert.fail(), jobPRs: () => [], mergeCommit: () => assert.fail(),
    nightCommits: () => [], stop: () => false,
    history: () => [{ id: 1, ts: new Date().toISOString(), item: 'job', name: 'intent', data: { name: 'Tirion edit', step: 'pin', pid: 4242 } }],
    launch: () => ({ pid: 777, alive: () => true, kill: async () => { throw new NotReady('Unregistered detached child'); } }),
  });
  assert.match(result.checks[0].detail, /may still be running \(supervisor PID 777\)\. Stop it with: touch \.alibi\/STOP/);
});

test('completed step replay is audited separately from interrupted step replay', t => {
  const { ledger, run } = fakeNight(t);
  for (const name of ['step-start', 'step-end', 'step-start']) ledger.event('job', name, { step: 'pin', attempt: 0 });
  const checks = auditSteps(ledger.history(run.date), []);
  assert.equal(checks[0].ok, false);
  assert.match(checks[0].detail, /job\/pin\/0/);
});
