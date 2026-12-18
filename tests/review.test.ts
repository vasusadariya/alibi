import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { redact } from '../src/config.ts';
import { compilerFailure, evidence, testFailure } from '../src/evidence.ts';
import type { Result } from '../src/process.ts';
import type { Plan } from '../src/model.ts';
import { inspect, mutationCheck, refactoredMutants } from '../src/mutate.ts';
import { fakeItem } from './fake-item.ts';

const plan: Plan = { file: 'scores.ts', line: 1, functionName: 'score', issueKey: 'issue-1', rule: 'typescript:S1',
  itemId: '1234567890abcdef', risk: 'medium', preserve: 'score bands' };
const fail = (stdout: string, stderr = ''): Result => ({ stdout, stderr, code: 1, timedOut: false });
const redactFake = (text: string) => redact(text, ['fake-secret']);

test('failed node:test TAP output retains names and useful error messages without secrets or local paths', () => {
  const report = testFailure(fail([
    'TAP version 13', '# Subtest: chart smoke', 'not ok 1 - chart smoke', '  ---',
    '  error: |-','    expected bar chart', '    found an empty chart at /Users/example/private',
    '  code: ERR_ASSERTION', '  stack: |-','    file:///tmp/example.ts:5:3', '  ...',
    'not ok 2 - score input', '  ---', "  error: 'unexpected fake-secret'", '  ...', 'ok 3 - unrelated',
  ].join('\n')));
  const safe = evidence(report, redactFake, '/tmp');
  assert.match(safe, /chart smoke: expected bar chart found an empty chart/);
  assert.match(safe, /score input: .*unexpected \[redacted\]/);
  assert.doesNotMatch(safe, /fake-secret|\/Users|\/tmp|unrelated/);
});

test('compiler errors retain code and relative location, with a bounded and sanitized fallback', () => {
  const result = fail('/Users/me/work/src/scores.ts(8,3): error TS2345: Argument is not assignable.',
    'fake-secret in file:///tmp/hidden/file.ts:3');
  const safe = evidence(compilerFailure(result), redactFake, '/Users/me/work');
  assert.match(safe, /src\/scores.ts\(8,3\): error TS2345/);
  assert.doesNotMatch(safe, /\/Users|\/tmp|fake-secret/);
  assert.equal(evidence('x'.repeat(5000), redactFake).length, 2999);
  assert.equal(evidence('password="secret with spaces" at https://user:pass@example.com/', redactFake),
    'password=[redacted] at https://[redacted]@example.com/');
});

test('the refactor checks the original plus new and changed helpers but not unchanged siblings', () => {
  const original = [
    'function score(x: number) { return x > 0 && x < 10 ? 2 : 3; }',
    'function stable(x: number) { return x === 9; }',
    'function changed(x: number) { return x < 4; }',
  ].join('\n');
  const update = [
    'function score(x: number) { return added(x) ? 2 : 3; }',
    'function stable(x: number) { return x === 9; }',
    'function changed(x: number) { return x <= 4; }',
    'function added(x: number) { return x > 0 && x < 10 && changed(x); }',
  ].join('\n');
  const mutants = refactoredMutants(plan, original, update);
  assert.equal(mutants.length, 6);
  assert.ok(mutants.some(mutant => mutant.label.startsWith('line 1:')));
  assert.ok(mutants.some(mutant => mutant.label.startsWith('line 3:')));
  assert.ok(mutants.some(mutant => mutant.label.startsWith('line 4:')));
  assert.ok(mutants.every(mutant => !mutant.label.startsWith('line 2:')));
});

test('lookup-table recheck falls back to witness and full suite; initial proof does not', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-lookup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = 'function score(x: number) { if (x === 0) return 1; return x === 1 ? 2 : 3; }';
  const lookup = 'function score(x: number) { return ({0: 1, 1: 2} as Record<number, number>)[x] ?? 3; }';
  writeFileSync(join(root, plan.file), lookup);
  const noMutation = async () => assert.fail('No eligible mutations');
  assert.equal((await mutationCheck(root, plan, noMutation)).ok, false);
  const recheck = await mutationCheck(root, plan, noMutation, original);
  assert.equal(recheck.ok, true);
  assert.match(recheck.detail, /0 possible mutants.*passing full suite/);
});

test('an unchanged anonymous callback is still selected when its original line moved', () => {
  const source = 'xs.map(x => { if (x > 0 && x < 4) return 1; return 0; });';
  const relocated = `// added documentation\n\n${source}`;
  const mutants = refactoredMutants({ ...plan, functionName: '<anonymous:1>' }, source, relocated);
  assert.equal(mutants.length, 4);
  assert.ok(mutants.every(mutant => mutant.label.startsWith('line 3:')));
});

test('test directory and test suffix exclusions preserve the intended precedence', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-path-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ['src/tests/score.ts', 'generated/score.ts', 'src/score.test.ts', 'src/score.d.ts']) {
    assert.equal(inspect(root, { ...plan, file }).reason, 'Test or generated file');
  }
  writeFileSync(join(root, 'scores.test-helper.ts'), 'function score(x: number) { return x > 0 && x < 10 ? 1 : 0; }');
  assert.equal(inspect(root, { ...plan, file: 'scores.test-helper.ts' }).reason, undefined);
});

test('PR starts with reviewable witness and fix evidence and gains the exact analysis link', async t => {
  const f = fakeItem(t);
  f.ops.prove = async () => [{ name: 'mutants', ok: true, detail: '7 of 8 caught' }];
  f.ops.recheck = async () => [{ name: 'typecheck', ok: true, detail: 'Typecheck passed' }];
  await f.run();
  const [initial, final] = f.calls.reviews;
  assert.equal(initial.title, 'typescript:S1: example');
  for (const text of ['Written by Tirion and checked by Alibi', 'Simplify the example', 'src/example.ts:1',
    'preserve behavior', '7 of 8 breaks caught', 'typecheck: passed', '**Reworks:** 0', 'open=issue-1']) {
    assert.ok(initial.body.includes(text), text);
  }
  assert.match(initial.body, /analysis pending/);
  assert.match(final.body, /analysisId=analysis-1.*OK/);
});
