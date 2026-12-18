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

test('planner falls back after a malformed response and a transport failure', async t => {
  const f = fakeNight(t);
  const jobs = makeJobs(f.root, [finding('a'), finding('b', 'typescript:S2')]);
  let calls = 0;
  const plan = await orderJobs([...jobs].reverse(), async (_role, _thread, input) => {
    assert.match(input, /typescript:S1.*Finding a|Finding a.*typescript:S1/);
    assert.match(input, /mutantCount.*const score|mutantCount.*if \(x/);
    if (++calls === 1) return JSON.stringify([answer('unknown')]);
    throw new Error('provider failure');
  }, 'test', text => text, f.emit);
  assert.equal(calls, 2);
  assert.deepEqual(plan.map(row => row.itemId), jobs.map(job => job.id));
  assert.ok(f.logs.some(row => row.event === 'planner fallback'));
});

test('the Verifier may add advice but never replaces evidence or changes the verdict', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  const ask = async () => JSON.stringify({ advice: 'Retain the zero branch before the default return.' });
  const advice = await explainRejection(verdict, ask, 'test', text => text, f.emit);
  assert.match(prompt('fix', job.plan!, verdict.explanation, advice), /expected 2, got 3[\s\S]*Retain the zero branch/);
  assert.equal(verdict.ok, false);
  for (const bad of [async () => 'not JSON', async () => { throw new Error('offline'); }]) {
    const fallback = await explainRejection(verdict, bad, 'test', text => text, f.emit);
    assert.equal(fallback, undefined);
    const task = prompt('fix', job.plan!, verdict.explanation, fallback);
    assert.match(task, /expected 2, got 3/);
    assert.doesNotMatch(task, /Verifier advice/);
  }
  assert.equal(f.logs.filter(row => row.event === 'verifier fallback').length, 2);
});

test('both roles run as real Omega agent steps against an in-memory model provider', async t => {
  const f = fakeNight(t);
  const provider: ModelProvider = { id: 'fake:local', supports: ['text'], async generate(request) {
    const messages = JSON.stringify(request.messages);
    assert.match(messages, /payload-for-test/);
    return { content: messages.includes('Order the supplied jobs') ? 'plan answer' : 'advice answer' };
  } };
  const ask = omegaCrew(join(f.root, 'omega.sqlite'), provider.id, provider);
  assert.equal(await ask('planner', 'test-plan', 'payload-for-test'), 'plan answer');
  assert.equal(await ask('verifier', 'test-advice', 'payload-for-test'), 'advice answer');
});

test('the Gemini key is redacted and excluded from child processes', t => {
  const old = process.env.GEMINI_API_KEY;
  t.after(() => { if (old === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = old; });
  process.env.GEMINI_API_KEY = 'gemini-test-canary';
  assert.equal(redactEnv('key gemini-test-canary'), 'key [redacted]');
  assert.equal(childEnv().GEMINI_API_KEY, undefined);
});
