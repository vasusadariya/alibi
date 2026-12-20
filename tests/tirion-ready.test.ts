import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preview } from '../src/report.ts';
import { parseEdit, requireTirion } from '../src/tirion.ts';
import { fakeNight } from './night-fake.ts';

const refusal = 'this ChatGPT account cannot use the model;\n  pick a different model';
const good = { outcome: { status: 'completed' }, exit_code: 0, session_id: 's', effective_model: 'example-model',
  tools: {}, permissions: {}, usage: {} };

test('Tirion failures keep a short single-line explanation', () => {
  const error = (raw: string) => parseEdit(1, raw, '', 'failed').error;
  assert.equal(error(JSON.stringify({ error: refusal })), 'this ChatGPT account cannot use the model; pick a different model');
  assert.equal(error(JSON.stringify({ error: 'x'.repeat(5000) }))?.length, 300);
  for (const raw of ['', '{}', '{"error":""}', '{"error":7}', '{"error":null}']) assert.equal(error(raw), undefined);
});

test('a night does not start unless Tirion answers', async () => {
  const asked: unknown[][] = [];
  await requireTirion('/repo', async (...args) => { asked.push(args); return parseEdit(0, JSON.stringify(good), '', 'completed'); });
  assert.deepEqual(asked.map(args => args.slice(2)), [[60, true]]);
  const answers = (code: number | null, raw: unknown, status = 'failed') =>
    requireTirion('/repo', async () => parseEdit(code, JSON.stringify(raw), '', status));
  await assert.rejects(answers(1, { error: refusal }), /nothing was started\. this ChatGPT account cannot use the model/);
  await assert.rejects(answers(1, { exit_classification: 'usage_limit' }), /usage or rate limit/);
  await assert.rejects(answers(75, {}), /unreachable/);
  await assert.rejects(answers(null, {}, 'timed_out'), /no answer within 60 seconds/);
  await assert.rejects(answers(0, { ...good, outcome: { status: 'failed' } }), /exit 0/);
});

test('the report names every Tirion model that did work', t => {
  const { root, ledger, run } = fakeNight(t);
  ledger.saveRun({ ...run, end: run.start + 1000, finalized: true });
  assert.match(preview(root, run.date, ledger), /Tirion model: not recorded/);
  for (const model of ['model-a', 'model-b', 'model-a']) {
    ledger.event('job', 'Tirion result', parseEdit(0, JSON.stringify({ ...good, effective_model: model }), '', 'completed'));
  }
  assert.match(preview(root, run.date, ledger), /Tirion model: model-a, model-b/);
});
