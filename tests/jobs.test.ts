import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemBranch } from '../src/model.ts';
import { prReview } from '../src/pr-review.ts';
import { prompt } from '../src/tirion.ts';
import { fakeItem, night } from './fake-item.ts';
import { day, fakeNight, finding, makeJobs, source } from './night-fake.ts';

test('grouped issues share an anonymous lexical slot and one inclusive task and PR', t => {
  const f = fakeNight(t);
  const issues = [finding('a'), finding('b', 'typescript:S1', 3), finding('other-rule', 'typescript:S2')];
  const jobs = makeJobs(f.root, issues);
  assert.equal(jobs.length, 2);
  const job = jobs.find(row => row.findings.length === 2)!;
  const shifted = makeJobs(f.root, issues.map(issue => ({ ...issue, line: issue.line! + 5 })), '\n'.repeat(5) + source);
  assert.deepEqual(shifted.map(row => row.id), jobs.map(row => row.id));
  assert.deepEqual(job.findings.map(issue => issue.key), ['a', 'b']);
  assert.match(prompt('fix', job.plan!), /a at line 2.*\nb|a at line 2.*\n- b at line 3/);
  assert.equal(itemBranch(job.plan!, day), `alibi/${day}-${job.id}`);
  const review = prReview('example', night, { id: job.id, issueKey: 'a', status: 'queued', step: 'prepare', reworks: 0 }, job.plan!, s => s);
  assert.match(review.body, /open=a.*\n.*open=b/);
});

test('Sonar column distinguishes two anonymous callbacks on the same line', t => {
  const f = fakeNight(t);
  const text = 'xs.map(x => x > 0 && x < 5 ? 1 : 2); xs.map(x => x > 0 && x < 8 ? 1 : 3);';
  const one = { ...finding('a', 'typescript:S1', 1), column: text.indexOf('>') };
  const two = { ...one, key: 'b', column: text.lastIndexOf('> 0') };
  const jobs = makeJobs(f.root, [one, two], text);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.plan));
});

test('one merged job records both closure results and cleans up once', async t => {
  const f = fakeItem(t);
  const p = f.item.plan!;
  f.update({ issueKeys: [p.issueKey, 'second-key'] });
  let refreshes = 0;
  f.ops.refresh = async () => { refreshes++; return { [p.issueKey]: true, 'second-key': false }; };
  let deletions = 0;
  f.ops.deleteBranch = () => { assert.equal(f.pr.state, 'MERGED'); deletions++; return true; };
  await f.run();
  await f.run();
  assert.equal(f.calls.merges.length, 1);
  assert.equal(refreshes, 1);
  assert.equal(deletions, 1);
  assert.deepEqual(f.saved().closures, { [p.issueKey]: true, 'second-key': false });
  assert.equal(f.saved().issueClosed, false);
});
