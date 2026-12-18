import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitHub } from '../src/github.ts';
import { deleteJobBranch, push } from '../src/git.ts';
import { finishNight } from '../src/report.ts';
import { fakeItem } from './fake-item.ts';
import { day, fakeNight, finding, makeJobs } from './night-fake.ts';

const sha = 'a'.repeat(40);
const branch = `alibi/${day}-1234567890abcdef`;
const result = (stdout: unknown) => ({ code: 0, stdout: JSON.stringify(stdout), stderr: '', timedOut: false });

test('PR reviews and rejection labels use REST, not Projects Classic GraphQL', t => {
  const { pr } = fakeItem(t);
  const commands: string[][] = [];
  const github = new GitHub('/fake', (_file, args) => {
    commands.push(args);
    const endpoint = args[5];
    if (endpoint.includes('/labels?')) return result([{ name: 'alibi-rejected' }]);
    return result({});
  }, () => 'git@github.com:example/example.git');
  github.update(pr.number, { title: 'title', body: 'body' });
  github.reject(pr);
  github.clearRejection(pr.number);
  assert.deepEqual(commands.map(cmd => [cmd[0], cmd[4], cmd[5]]), [
    ['api', 'PATCH', 'repos/example/example/pulls/1'], ['api', 'GET', 'repos/example/example/labels/alibi-rejected'],
    ['api', 'POST', 'repos/example/example/issues/1/labels'], ['api', 'GET', 'repos/example/example/issues/1/labels?per_page=100'],
    ['api', 'DELETE', 'repos/example/example/issues/1/labels/alibi-rejected'],
  ]);
  assert.deepEqual(commands[2].slice(6), ['-F', 'labels[]=alibi-rejected']);
});

test('night PR is created as a draft if ahead, reused on retry, and only updated through REST', t => {
  const { pr } = fakeItem(t);
  const summary = { ...pr, headRefName: `branch-night-${day}`, baseRefName: 'main' };
  const commands: string[][] = [];
  let created = false;
  const github = new GitHub('/fake', (_file, args) => {
    commands.push(args);
    if (args[1] === 'list') return result(created ? [summary] : []);
    if (args[1] === 'create') { created = true; return result({}); }
    if (args.includes(`repos/example/example/compare/main...${summary.headRefName}`)) return result({ ahead_by: 1 });
    if (args.includes('PATCH')) return result({});
    return assert.fail(`Unexpected gh command: ${args.join(' ')}`);
  }, () => 'git@github.com:example/example.git');
  assert.equal(github.nightDraft(summary.headRefName, { title: 'today', body: 'merged fixes' }), pr.url);
  assert.equal(github.nightDraft(summary.headRefName, { title: 'today', body: 'updated fixes' }), pr.url);
  assert.equal(commands.filter(args => args.includes('create') && args.includes('--draft') && args.includes('main')).length, 1);
  assert.equal(commands.filter(args => args.includes('PATCH')).length, 1);
  assert.ok(commands.every(args => !args.includes('merge')));
});

test('push and deletion safety allow only dated job refs and protect moved remote heads', () => {
  const ref = `refs/heads/${branch}`;
  const commands: string[][] = [];
  let remote: string | undefined;
  const fake = (_root: string, ...args: string[]) => {
    commands.push(args);
    return args[0] === 'ls-remote' && remote ? `${remote}\t${ref}` : '';
  };
  assert.throws(() => push('/fake', sha, 'main', fake), /Unsafe/);
  assert.throws(() => push('/fake', sha, 'alibi/1234567890abcdef', fake), /Unsafe/);
  push('/fake', sha, branch, fake);
  assert.deepEqual(commands.pop(), ['push', 'origin', `${sha}:${ref}`]);
  assert.throws(() => deleteJobBranch('/fake', 'main', sha, fake), /Unsafe/);
  assert.equal(deleteJobBranch('/fake', branch, sha, fake), true);
  assert.equal(commands.at(-1)?.[0], 'ls-remote');
  remote = 'b'.repeat(40);
  assert.equal(deleteJobBranch('/fake', branch, sha, fake), false);
  assert.equal(commands.at(-1)?.[0], 'ls-remote');
  remote = sha;
  assert.equal(deleteJobBranch('/fake', branch, sha, fake), true);
  assert.deepEqual(commands.at(-1), ['push', `--force-with-lease=${ref}:${sha}`, 'origin', `:${ref}`]);
});

test('report writes before GitHub and records separate work, idle and outage durations', async t => {
  const f = fakeNight(t);
  const [job] = makeJobs(f.root, [finding('a')]);
  f.ledger.save({ id: job.id, issueKey: 'a', status: 'merged', date: day, reworks: 0, step: 'close',
    plan: job.plan, pr: 2, prUrl: 'https://github.com/example/example/pull/2', closures: { a: false } });
  const control = f.control(f.run);
  control.phase('working');
  f.advance(20_000);
  control.phase('idle');
  f.advance(40_000);
  control.phase('outage');
  f.advance(60_000);
  f.run.stop = 'Window ended';
  let drafts = 0;
  const path = join(f.root, 'runs', day, 'report.md');
  const draft = 'https://github.com/example/example/pull/3';
  const ports = {
    draft(_branch: string, review: { body: string }) {
      assert.match(readFileSync(path, 'utf8'), /closure unconfirmed: a/);
      assert.match(review.body, /PR #2/);
      if (++drafts === 1) throw new Error('GitHub temporarily offline');
      return draft;
    },
    readPR: () => assert.fail('No merge in progress'), deleteBranch: () => assert.fail('Already terminal'),
  };
  finishNight(f.root, f.ledger, f.run, ports, f.emit, f.clock.now());
  assert.match(readFileSync(path, 'utf8'), /Draft PR unavailable.*offline/);
  finishNight(f.root, f.ledger, f.run, ports, f.emit, f.clock.now());
  const report = readFileSync(path, 'utf8');
  assert.match(report, /pull\/3/);
  assert.match(report, /Start: .*end: /);
  assert.match(report, /Total: 0h 2m 0s; working: 0h 0m 20s; idle: 0h 0m 40s; outage wait: 0h 1m 0s/);
});
