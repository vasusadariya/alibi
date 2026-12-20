import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelProvider } from '@future-agi/omega-core';
import { explainRejection, omegaCrew, orderJobs, validatePlan } from '../src/crew.ts';
import { childEnv, redactEnv } from '../src/config.ts';
import { prompt } from '../src/tirion.ts';
import type { Verdict } from '../src/model.ts';
import { answer, fakeNight, finding, makeJobs } from './night-fake.ts';

const verdict: Verdict = { itemId: '1234567890abcdef', stage: 'fix', ok: false,
  explanation: 'score test: expected 2, got 3', checks: [{ name: 'score test', ok: false, detail: 'expected 2, got 3' }] };

for (const ids of [['a'], ['a', 'c'], ['a', 'a']]) {
  test(`planner rejects an invalid job list (${ids.join(',')})`, () => {
    assert.throws(() => validatePlan(JSON.stringify(ids.map(answer)), ['a', 'b']), /Missing|Unknown|duplicate/);
  });
}

test('planner accepts plain JSON or one complete JSON fence, without relaxing validation', () => {
  const rows = [answer('b'), answer('a')];
  const json = JSON.stringify(rows);
  for (const text of [json, `\n\`\`\`JSON\r\n${json}\r\n\`\`\`\n`, `\`\`\`\n${json}\n\`\`\``]) {
    assert.deepEqual(validatePlan(text, ['a', 'b']), rows);
  }
  assert.deepEqual(validatePlan(JSON.stringify({ plan: rows }), ['a', 'b']), rows);
  assert.throws(() => validatePlan(JSON.stringify({ plan: rows, extra: true }), ['a', 'b']), /Invalid answer schema/);
  assert.throws(() => validatePlan(JSON.stringify({ plan: [{ ...rows[0], preserve: true }] }), ['b']), /invalid_type/);
  const fence = `\`\`\`json\n${json}\n\`\`\``;
  for (const text of [`Here is the plan:\n${fence}`, `${fence}\nDone`, `${fence}\n${fence}`, fence.slice(0, -3)]) {
    assert.throws(() => validatePlan(text, ['a', 'b']), /Invalid JSON/);
  }
  for (const row of [{ ...answer('a'), extra: true }, { ...answer('a'), risk: 'none' }, { ...answer('a'), preserve: ' ' }]) {
    assert.throws(() => validatePlan(`\`\`\`json\n${JSON.stringify([row])}\n\`\`\``, ['a']), /Invalid answer schema/);
  }
});

test('planner logs a bounded redacted rejected answer, then falls back after a transport failure', async t => {
  const f = fakeNight(t);
  const jobs = makeJobs(f.root, [finding('a'), finding('b', 'typescript:S2')]);
  let calls = 0;
  const secret = 'planner-canary';
  const rejected = JSON.stringify([answer(`${'x'.repeat(280)}${secret.repeat(3)}${'x'.repeat(50)}`)]);
  const clean = (text: string) => text.replaceAll(secret, '[redacted]');
  const plan = await orderJobs([...jobs].reverse(), async (_role, _thread, input) => {
    assert.match(input, /typescript:S1.*Finding a|Finding a.*typescript:S1/);
    assert.match(input, /mutantCount.*const score|mutantCount.*if \(x/);
    if (++calls === 1) return rejected;
    assert.match(input, /Previous attempt rejected: Unknown or duplicate job/);
    throw new Error(`provider failure ${secret}`);
  }, 'test', clean, f.emit);
  assert.equal(calls, 2);
  assert.deepEqual(f.logs.filter(row => row.event === 'agent step-error'), [
    { event: 'agent step-error', agent: 'planner', attempt: 1, detail: 'Unknown or duplicate job',
      preview: clean(rejected).slice(0, 300) },
    { event: 'agent step-error', agent: 'planner', attempt: 2, detail: 'Model failed: provider failure [redacted]' },
  ]);
  assert.doesNotMatch(JSON.stringify(f.logs), new RegExp(secret));
  assert.deepEqual(plan.map(row => row.itemId), jobs.map(job => job.id));
  assert.ok(f.logs.some(row => row.event === 'planner fallback'));
});

test('the Verifier may add advice but never replaces evidence or changes the verdict', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  const ask = async () => '```json\n{"advice":"Retain the zero branch before the default return."}\n```';
  const advice = await explainRejection(verdict, ask, 'test', text => text, f.emit);
  assert.match(prompt('fix', job.plan!, verdict.explanation, advice), /expected 2, got 3[\s\S]*Retain the zero branch/);
  assert.equal(verdict.ok, false);
  const extra = '```json\n{"advice":"Try again","token":"verifier-canary","path":"/Users/example/private"}\n```';
  for (const bad of [async () => 'not JSON', async () => extra, async () => { throw new Error('offline'); }]) {
    const fallback = await explainRejection(verdict, bad, 'test', text => text, f.emit);
    assert.equal(fallback, undefined);
    const task = prompt('fix', job.plan!, verdict.explanation, fallback);
    assert.match(task, /expected 2, got 3/);
    assert.doesNotMatch(task, /Verifier advice/);
  }
  assert.deepEqual(f.logs.filter(row => row.event === 'verifier fallback'), [
    { event: 'verifier fallback', agent: 'verifier', evidence: verdict.explanation,
      detail: 'Invalid JSON; using evidence only', preview: 'not JSON' },
    { event: 'verifier fallback', agent: 'verifier', evidence: verdict.explanation,
      detail: 'Invalid answer schema (unrecognized_keys); using evidence only',
      preview: extra.replace('verifier-canary', '[redacted]').replace('/Users/example/private', '[local path]') },
    { event: 'verifier fallback', agent: 'verifier', evidence: verdict.explanation,
      detail: 'Model advice unavailable; using evidence only' },
  ]);
});

test('all model roles run as real Omega agent steps against an in-memory provider', async t => {
  const f = fakeNight(t);
  const provider: ModelProvider = { id: 'fake:local', supports: ['text'], async generate(request) {
    const messages = JSON.stringify(request.messages);
    assert.match(messages, /payload-for-test/);
    if (messages.includes('Rate the supplied jobs')) {
      assert.match(messages, /0123456789abcdef/);
      assert.match(messages, /one sentence naming the inputs and outputs/);
      return { content: 'plan answer' };
    }
    if (messages.includes('Full example')) {
      assert.match(messages, /headline.*summary.*priorities.*why/);
      assert.match(messages, /No digits, file names, rule IDs, backticks, abbreviations/);
      assert.match(messages, /No dots inside a sentence/);
      return { content: 'reporter answer' };
    }
    assert.match(messages, /surviving mutant means the test is too weak/);
    return { content: 'advice answer' };
  } };
  const ask = omegaCrew(join(f.root, 'omega.sqlite'), provider.id, provider);
  assert.equal(await ask('planner', 'test-plan', 'payload-for-test'), 'plan answer');
  assert.equal(await ask('verifier', 'test-advice', 'payload-for-test'), 'advice answer');
  assert.equal(await ask('reporter', 'test-reporter', 'payload-for-test'), 'reporter answer');
});

test('planner retries with the specific preservation type error', async t => {
  const f = fakeNight(t);
  const jobs = makeJobs(f.root, [finding('a')]);
  const row = answer(jobs[0].id);
  let calls = 0;
  await orderJobs(jobs, async (_role, _thread, input) => {
    if (++calls === 1) return JSON.stringify({ plan: [{ ...row, preserve: true }] });
    assert.match(input, /Previous attempt rejected: .*preserve must be a string/);
    return JSON.stringify({ plan: [row] });
  }, 'test', text => text, f.emit);
  assert.equal(calls, 2);
  assert.ok(!f.logs.some(row => row.event === 'planner fallback'));
});

test('Omega preserves the model provider failure, and the Verifier receives its edit scope', async t => {
  const { root, emit } = fakeNight(t);
  const provider: ModelProvider = { id: 'fake:offline', supports: ['text'], async generate() {
    throw new Error('provider refused test request');
  } };
  const ask = omegaCrew(join(root, 'omega.sqlite'), provider.id, provider);
  await assert.rejects(ask('planner', 'failure', 'input'), /provider refused test request/);
  const witness = { ...verdict, stage: 'witness' as const, explanation: '2 survivors' };
  await explainRejection(witness, async (_role, _thread, text) => {
    const input = JSON.parse(text);
    assert.equal(input.stage, 'witness');
    assert.equal(input.editableFile, 'tests/alibi.test.ts');
    assert.equal(input.evidence, '2 survivors');
    return '{"advice":"Add test assertions for both survivors."}';
  }, 'test', text => text, emit, 'tests/alibi.test.ts');
});

test('the Gemini key is redacted and excluded from child processes', t => {
  const old = process.env.GEMINI_API_KEY;
  t.after(() => { if (old === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = old; });
  process.env.GEMINI_API_KEY = 'gemini-test-canary';
  assert.equal(redactEnv('key gemini-test-canary'), 'key [redacted]');
  assert.equal(childEnv().GEMINI_API_KEY, undefined);
});
