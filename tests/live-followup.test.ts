import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nightLimits, type Config } from '../src/config.ts';
import { groupJobs } from '../src/jobs.ts';
import { inspect } from '../src/mutate.ts';
import { preflight, preflightProbes } from '../src/preflight.ts';
import { renderReport } from '../src/report.ts';
import { sameEmit } from '../src/type-proof.ts';
import { fakeItem } from './fake-item.ts';
import { fakeNight, finding } from './night-fake.ts';

const rule = 'typescript:S6759';

test('type-only findings group by rule and file, without requiring a function or mutants', t => {
  const { root } = fakeNight(t);
  for (const file of ['card.ts', 'card.tsx', 'card.test.tsx']) writeFileSync(join(root, file), 'export type Card = { title: string };');
  const jobs = groupJobs(root, [
    { ...finding('one', rule), file: 'card.ts' }, { ...finding('two', rule), file: 'card.ts', line: null },
    { ...finding('three', rule), file: 'card.tsx' }, { ...finding('test', rule), file: 'card.test.tsx' },
    { ...finding('unlisted', 'typescript:S9999'), file: 'card.tsx' },
  ]);
  const eligible = jobs.filter(job => job.plan);
  assert.equal(eligible.length, 2);
  assert.equal(eligible.find(job => job.plan?.file === 'card.ts')?.findings.length, 2);
  assert.ok(eligible.every(job => job.plan?.proof === 'type-only' && !job.info.mutants.length));
});

test('type-only emit compares exact output with project settings for TS and TSX', t => {
  const { root } = fakeNight(t);
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, jsx: 'preserve', target: 'ES2022' },
    files: ['card.ts', 'view.tsx'] }));
  writeFileSync(join(root, 'card.ts'), 'export {};');
  writeFileSync(join(root, 'view.tsx'), 'export {};');
  for (const [file, value] of [['card.ts', '1'], ['view.tsx', '<div />']]) {
    const before = `export const card = ${value};`;
    writeFileSync(join(root, file), `type Card = unknown;\nexport const card: Card = ${value};`);
    const proof = sameEmit(root, file, before);
    assert.equal(proof.ok, true, `${file}: ${proof.detail}`);
    assert.match(sameEmit(root, file, 'export const card = 2;').detail, /JavaScript differs/);
  }
  assert.equal(sameEmit(root, 'missing.ts', 'export {};').ok, false);
});

test('type-only workflow omits mutants, drops changed output, and records successful proof', async t => {
  for (const ok of [false, true]) {
    const f = fakeItem(t);
    f.update({ plan: { ...f.item.plan!, rule, proof: 'type-only' } });
    f.ops.existing = f.ops.prove = async () => assert.fail('Type-only verification does not run a mutation proof');
    f.ops.recheck = async () => [
      { name: 'emitted JavaScript', ok, detail: ok ? 'Byte-identical JavaScript' : 'Emitted JavaScript differs' },
      { name: 'full tests', ok: true, detail: 'Suite passed' },
      { name: 'typecheck', ok: true, detail: 'Typecheck passed' },
    ];
    await f.run();
    assert.equal(f.saved().reworks, 0);
    assert.equal(f.calls.edits, 1);
    assert.equal(f.calls.gates, Number(ok));
    assert.equal(f.saved().status, ok ? 'merged' : 'dropped');
    if (ok) {
      assert.match(f.calls.reviews.at(-1)!.body, /Type-only proof.*Byte-identical JavaScript/);
      const { ledger, run } = fakeNight(t);
      ledger.save({ ...f.saved(), date: run.date });
      assert.match(renderReport(run, ledger), /Byte-identical JavaScript; typecheck, suite and exact gate passed/);
    }
  }
});

test('mutants cover arithmetic, numeric values, booleans, calls and return values', t => {
  const { root } = fakeNight(t);
  const text = `function f(s: string, x: number) { const n = x + 2 - 3; const yes = true;\n  if (yes === false) return n; return s.replace('x', '').trim().toLowerCase(); }`;
  writeFileSync(join(root, 'sample.ts'), text);
  const { mutants } = inspect(root, { file: 'sample.ts', line: 1 });
  for (const label of ['+ → -', '- → +', 'increase number by 1', 'flip boolean to false', 'flip boolean to true',
    'remove .replace()', 'remove .trim()', 'remove .toLowerCase()', 'return null', 'return empty string']) {
    assert.ok(mutants.some(mutant => mutant.label.endsWith(label)), label);
  }
});

const config: Config = { home: '/alibi', target: '/target', worktrees: '/trees', database: 'postgres://127.0.0.1/radar',
  organization: 'org', project: 'radar', token: 'present' };
const env = { TIRION_BINARY: process.execPath, ALIBI_MODEL: 'gemini:gemini-2.5-flash', GEMINI_API_KEY: 'test-key' };

test('night preflight validates prerequisites before workers and avoids credential-bearing errors', async () => {
  const probes = { gh: () => true, sonar: async () => true, database: (url: URL) => url.hostname === '127.0.0.1' };
  const none = { gh: () => assert.fail('Probe must not start for missing configuration'), sonar: probes.sonar, database: probes.database };
  await preflight(config, env, probes);
  for (const [variable, value] of [['TIRION_BINARY', 'relative'], ['ALIBI_MODEL', ''], ['GEMINI_API_KEY', '']]) {
    await assert.rejects(preflight(config, { ...env, [variable]: value }, none), new RegExp(variable));
  }
  await assert.rejects(preflight({ ...config, token: '' }, env, none), /SONAR_TOKEN/);
  await assert.rejects(preflight({ ...config, database: 'postgres://remote/radar' }, env, none), /TEST_DATABASE_URL/);
  await assert.rejects(preflight(config, env, { ...probes, gh: () => false }), /GitHub sign-in/);
  await assert.rejects(preflight(config, env, { ...probes, sonar: async () => false }), /SONAR_TOKEN/);
  await assert.rejects(preflight(config, env, { ...probes, database: () => { throw new Error('secret'); } }),
    error => error instanceof Error && /TEST_DATABASE_URL/.test(error.message) && !error.message.includes('secret'));
  const fakeRun: Parameters<typeof preflightProbes>[2] = (file, args, _cwd, options) => {
    if (file === 'gh') assert.deepEqual(args, ['auth', 'status', '--hostname', 'github.com']);
    else {
      assert.equal(file, 'psql');
      assert.deepEqual(args, ['-X', '-w', '-Atqc', 'SELECT 1']);
      assert.equal(options?.PGHOST, '127.0.0.1');
    }
    return { code: 0, stdout: '1\n', stderr: '', timedOut: false };
  };
  assert.equal(preflightProbes(config, env, fakeRun).gh(), true);
  assert.equal(preflightProbes(config, env, fakeRun).database(new URL(config.database)), true);
});

test('default brakes allow 80 jobs and 200 Tirion launches', () => {
  assert.equal(nightLimits.jobs, 80);
  assert.equal(nightLimits.edits, 200);
});
