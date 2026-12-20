import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkEnvFiles, localDatabase, readConfig, redact } from '../src/config.ts';
import { hasCompilerDiagnostic } from '../src/checks.ts';
import { squashArgs } from '../src/github.ts';
import { guard } from '../src/guard.ts';
import type { Diff } from '../src/guard.ts';
import { Ledger } from '../src/ledger.ts';
import { nightBranch, witnessPath } from '../src/model.ts';
import type { Plan } from '../src/model.ts';
import { inspect, mutationCheck } from '../src/mutate.ts';
import { unchanged, witnessHash } from '../src/verification.ts';

const plan: Plan = { itemId: '1234567890abcdef', issueKey: 'fake', rule: 'typescript:S1', file: 'sample.ts',
  line: 1, functionName: 'accept', preserve: 'observable behavior', risk: 'medium' };
const witness = witnessPath(plan);
const diff = (paths: string[], added = ['return true;'], lines = 2, unsafeMode = false): Diff => ({ paths, added, lines, unsafeMode });
const pin = (change: Diff) => guard(change, 'pin', witness, witness);
const fix = (change: Diff) => guard(change, 'fix', plan.file, witness);

function temp(t: TestContext): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-check-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('compiler routing checks diagnostic locations, not mentions in error text', () => {
  for (const file of [witness, `./${witness}`, `/target/${witness}`]) {
    assert.ok(hasCompilerDiagnostic(`${file}(23,3): error TS2322: Wrong type`, '/target', witness));
  }
  assert.ok(hasCompilerDiagnostic(`\x1b[96m${witness}\x1b[0m:23:3 - error TS2322: Wrong type`, '/target', witness));
  assert.ok(!hasCompilerDiagnostic(`src/file.ts(23,3): error TS2322: Wrong type in ${witness}`, '/target', witness));
  assert.ok(!hasCompilerDiagnostic(`/other/${witness}(23,3): error TS2322: Wrong type`, '/target', witness));
});

test('compiler diagnostics reject malformed and very long locations without mistaking message text for a path', () => {
  const check = (text: string) => hasCompilerDiagnostic(text, '/target', witness);
  for (const line of [`${witness}(2,): error TS2322: message`, `${witness}:2:3- error TS2322: message`,
    `${witness}(2,3): error TS: message`, `${witness}(2,3):error TS2322: message`, `${witness}(2,3): warning TS2322: message`]) {
    assert.equal(check(line), false, line);
  }
  assert.ok(check(`\t${witness}:2:3\t-\terror TS2322: message\r\nmore`));
  const long = '9'.repeat(200_000);
  assert.ok(check(`${witness}(2,3): error TS2322: ${long}`));
  assert.ok(!check(`${long}(2,3): error TS2322: Wrong type in ${witness}`));
  assert.ok(!check(`${witness}(2,${long}x): error TS2322: message`));
});

test('diff guard accepts only matching, narrow changes within 200 lines', () => {
  assert.ok(pin(diff([witness])).ok);
  assert.ok(fix(diff([plan.file], [], 200)).ok);
  assert.match(pin(diff([witness, plan.file])).detail, /outside/);
  assert.match(fix(diff([plan.file, 'other.ts'])).detail, /outside/);
  assert.match(fix(diff([plan.file, witness])).detail, /witness/);
  assert.match(fix(diff([])).detail, /No expected diff/);
  assert.match(fix(diff([plan.file], [], 201)).detail, /exceeds/);
  assert.match(fix(diff([plan.file], [], 1, true)).detail, /mode/);
});

for (const file of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  '.github/workflows/ci.yml', '.circleci/config.yml', '.gitlab-ci.yml', 'Jenkinsfile', 'sonar-project.properties']) {
  test(`guard rejects changes to ${file}`, () => assert.match(fix(diff([file])).detail, /protected configuration/));
}
for (const token of ['NOSONAR', 'eslint-disable', '@ts-ignore', '@ts-expect-error', 'test.skip', 'test.only']) {
  test(`guard rejects added ${token}`, () => assert.match(fix(diff([plan.file], [`// ${token}`])).detail, /suppression or test selector/));
}

test('reject remote DBs, misleading local URLs, and malformed inputs before touching the target', () => {
  for (const invalid of ['postgres://db.example/alibi', 'postgres://localhost@db.example/alibi', 'not a URL',
    'https://localhost/alibi', 'postgres://localhost/alibi?host=remote', 'postgres://localhost/alibi#fragment',
    'postgres://local%68ost/alibi', 'postgres://localhost/alibi?']) {
    assert.throws(() => readConfig('/not-a-checkout', { TEST_DATABASE_URL: invalid }), /TEST_DATABASE_URL/);
  }
  assert.equal(localDatabase('postgresql://user:pass@localhost:5432/test'), 'postgresql://user:pass@localhost:5432/test');
  assert.equal(localDatabase('postgres://127.0.0.1/test'), 'postgres://127.0.0.1/test');
});

test('rejects target env overrides, including broken symlinks', t => {
  const root = temp(t);
  assert.doesNotThrow(() => checkEnvFiles(root));
  symlinkSync(join(root, 'missing'), join(root, '.env.local'));
  assert.throws(() => checkEnvFiles(root), /\.env\.local/);
  const other = temp(t);
  writeFileSync(join(other, '.env.test'), '');
  assert.throws(() => checkEnvFiles(other), /\.env\.test/);
});

test('date and night branch are unchanged on restart after midnight', t => {
  const path = join(temp(t), 'ledger.sqlite');
  let ledger = new Ledger(path);
  assert.equal(nightBranch(ledger.night('2026-12-20').date), 'branch-night-2026-12-20');
  ledger.close();
  ledger = new Ledger(path);
  t.after(() => ledger.close());
  assert.equal(nightBranch(ledger.night('2026-12-21').date), 'branch-night-2026-12-20');
  ledger.save({ id: plan.itemId, issueKey: plan.issueKey, status: 'gated', step: 'merge', reworks: 1 });
  assert.throws(() => ledger.night('2026-12-21', true), /unfinished/);
});

test('GitHub squash command always includes the gated head SHA', () => {
  const sha = 'a'.repeat(40);
  const proof = { title: 'typescript:S4624: hunter', body: 'Exact gate OK; 8 of 8 caught' };
  assert.deepEqual(squashArgs(2, sha, proof), ['pr', 'merge', '2', '--squash', '--match-head-commit', sha,
    '--subject', proof.title, '--body', proof.body]);
  assert.throws(() => squashArgs(2, 'HEAD', proof));
});

test('a changed witness no longer matches its recorded hash', t => {
  const root = temp(t);
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, witness), 'original');
  const item = { id: plan.itemId, issueKey: plan.issueKey, status: 'fixed', step: 'recheck', reworks: 0,
    witnessHash: witnessHash(root, plan) } as const;
  assert.ok(unchanged(root, item, plan).ok);
  writeFileSync(join(root, witness), 'rewritten');
  assert.equal(unchanged(root, item, plan).ok, false);
});

test('redacts real values regardless of prefix and common token formats', () => {
  const input = 'credential=plain-secret, ghp_abcdefghijklmnop postgres://user:password@localhost/test';
  assert.equal(redact(input, ['plain-secret']), 'credential=[redacted], [redacted] [redacted database URL]');
});

test('mutation check rejects a weak test and passes a strong one, restoring source each time', async t => {
  const root = temp(t);
  const file = join(root, plan.file);
  const source = 'function accept(x: number) { return x > 1 && x < 5 && x !== 3; }';
  writeFileSync(file, source);
  assert.equal(inspect(root, plan).mutants.length, 10);
  const run = (inputs: number[]) => async () => {
    const body = readFileSync(file, 'utf8').match(/\{(.*)\}/)?.[1];
    const actual = new Function('x', body!);
    const expected = (x: number) => x > 1 && x < 5 && x !== 3;
    return { caught: inputs.some(x => actual(x) !== expected(x)) };
  };
  const weak = await mutationCheck(root, plan, run([2]));
  assert.equal(weak.ok, false);
  assert.match(weak.detail, /survived/);
  assert.equal(readFileSync(file, 'utf8'), source);
  const strong = await mutationCheck(root, plan, run([0, 1, 2, 3, 4, 5, 6]));
  assert.equal(strong.ok, true);
  assert.match(strong.detail, /8 of 8 caught/);
  assert.equal(readFileSync(file, 'utf8'), source);
});
