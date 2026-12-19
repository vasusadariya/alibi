import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Checks } from '../src/checks.ts';
import { commit, deleteJobBranch, git, push, Trees, UnsafeGitRef } from '../src/git.ts';
import { GitHub } from '../src/github.ts';
import { operations } from '../src/item-operations.ts';
import { Machine } from '../src/machine.ts';
import { itemBranch, nightBranch } from '../src/model.ts';
import { Sonar } from '../src/sonar.ts';
import { runOne } from '../src/workflow.ts';
import { fakeItem, otherSha } from './fake-item.ts';
import { day, fakeNight, finding, makeJobs, source } from './night-fake.ts';

function localRemote(root: string, date: string) {
  const target = join(root, 'checkout');
  const bare = join(root, 'origin.git');
  const night = nightBranch(date);
  mkdirSync(target);
  git(root, 'init', '--bare', bare);
  git(target, 'init', `--initial-branch=${night}`);
  git(target, 'config', 'user.name', 'Alibi test');
  git(target, 'config', 'user.email', 'alibi@example.invalid');
  git(target, 'remote', 'add', 'origin', bare);
  mkdirSync(join(target, 'node_modules'));
  writeFileSync(join(target, '.gitignore'), '/node_modules\n');
  writeFileSync(join(target, 'example.ts'), source);
  git(target, 'add', '--', '.gitignore', 'example.ts');
  git(target, 'commit', '--no-gpg-sign', '-m', 'Local baseline');
  const base = git(target, 'rev-parse', 'HEAD');
  push(target, base, night);
  const remoteHead = (branch: string) => git(bare, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
  return { target, bare, base, night, remoteHead };
}

test('real push and deletion accept exactly the dated item branch and optional retry suffix', t => {
  const f = fakeNight(t);
  const date = `${day}-2`;
  const { target, base, night, remoteHead } = localRemote(f.root, date);
  const { plan } = makeJobs(f.root, [finding('a')])[0];
  const first = itemBranch(plan!, date);
  const retry = itemBranch({ ...plan!, retry: true }, date);
  for (const branch of [first, retry]) {
    push(target, base, branch);
    assert.equal(remoteHead(branch), base);
    assert.equal(deleteJobBranch(target, branch, otherSha), false);
    assert.equal(remoteHead(branch), base);
    assert.equal(deleteJobBranch(target, branch, base), true);
    assert.equal(remoteHead(branch), '');
    assert.equal(deleteJobBranch(target, branch, base), true);
  }
  const noGit = () => assert.fail('An unsafe ref must be rejected before running Git');
  for (const branch of ['main', itemBranch(plan!), `${first}-other`, `${retry}-retry`, `${retry}/more`,
    `${retry}\n`, `${first}-Retry`, `${night}-retry`, `refs/heads/${retry}`, retry.replace(plan!.itemId, 'ABCDEF0123456789')]) {
    assert.throws(() => push(target, base, branch, noGit), UnsafeGitRef);
    assert.throws(() => deleteJobBranch(target, branch, base, noGit), UnsafeGitRef);
  }
  assert.throws(() => deleteJobBranch(target, night, base, noGit), UnsafeGitRef);
});

for (const operation of ['push', 'deletion'] as const) {
  test(`an unsafe ${operation} ref stops the job immediately without a night outage`, async t => {
    const f = fakeNight(t);
    const item = fakeItem(t);
    const jobs = makeJobs(f.root, [finding('a')]);
    const noGit = () => assert.fail('An unsafe ref must never reach Git');
    let attempts = 0;
    const unsafe = `alibi/${day}-${jobs[0].id}-retry-extra`;
    if (operation === 'push') item.ops.push = () => { attempts++; push(f.root, otherSha, unsafe, noGit); };
    else item.ops.deleteBranch = () => { attempts++; return deleteJobBranch(f.root, unsafe, otherSha, noGit); };
    item.pr.headRefName = itemBranch(jobs[0].plan!, day);
    f.run.maxItems = 1;
    await f.loop({ snapshot: async () => ({ jobs, sha: otherSha, issues: 1 }),
      execute: (job, controls) => runOne(join(f.root, 'omega.sqlite'), new Machine(f.ledger, item.ops, job, item.pr.baseRefName, f.emit, undefined, controls)),
    }).work();
    const saved = f.ledger.item(jobs[0].id, day)!;
    assert.equal(saved.status, operation === 'push' ? 'dropped' : 'merged');
    assert.match(saved.reason ?? '', new RegExp(`Unsafe ${operation} ref`));
    assert.equal(saved.reworks, 0);
    assert.equal(attempts, 1);
    assert.equal(item.calls.closes, 1);
    assert.equal(f.run.retries, 0);
    assert.ok(!f.logs.some(row => row.event === 'outage wait'));
  });
}

test('an unsafe push also stops a standalone item without service backoff', async t => {
  const f = fakeItem(t);
  f.ops.push = () => push(f.root, otherSha, 'main', () => assert.fail('An unsafe ref must never reach Git'));
  await f.run();
  assert.equal(f.saved().status, 'dropped');
  assert.match(f.saved().reason ?? '', /Unsafe push ref/);
  assert.deepEqual(f.calls.backoff, []);
});

test('a second pass reworks and squash-merges through a local bare remote without touching the first branch', async t => {
  const f = fakeNight(t);
  const fake = fakeItem(t);
  const { target, bare, base, night, remoteHead } = localRemote(f.root, day);
  const [job] = makeJobs(f.root, [finding('a')]);
  const plan = { ...job.plan!, proof: 'type-only' as const };
  const first = itemBranch(plan, day);
  const retry = itemBranch({ ...plan, retry: true }, day);
  push(target, base, first);
  f.ledger.save({ date: day, id: job.id, issueKey: 'a', status: 'dropped', step: 'close', reworks: 2,
    pr: 1, reason: 'First pass rejected', plan });
  const config = { home: f.root, target, worktrees: join(f.root, 'trees'), organization: 'unused', project: 'unused',
    token: 'unused', database: 'postgresql://localhost/test' };
  const trees = new Trees(config);
  const worktree = `${day}-${job.id}-retry`;
  const github = new GitHub(target, () => assert.fail('No live GitHub commands'), () => 'git@github.com:example/example.git');
  const local = operations({ trees, night, date: day, github, sonar: new Sonar(config),
    checks: new Checks(config, f.ledger.clean), project: config.project, clean: f.ledger.clean,
    lcov: () => assert.fail('No live scanner'), refresh: fake.ops.refresh });
  const pr = { ...fake.pr, number: 2, headRefName: retry, baseRefName: night };
  const edits: (string | undefined)[] = [];
  const pushed: string[] = [];
  const readPR = (number: number) => {
    assert.equal(number, 2);
    const headRefOid = remoteHead(retry);
    assert.ok(headRefOid, 'The PR head must exist in the bare remote');
    return { ...pr, headRefOid };
  };
  const ops = { ...fake.ops, prepare: local.prepare, validate: local.validate, snapshot: local.snapshot,
    fixCommit: local.fixCommit, push: local.push, deleteBranch: local.deleteBranch, close: local.close,
    edit: async (...args: Parameters<typeof fake.ops.edit>) => {
      const [stage, item, plan] = args;
      assert.equal(stage, 'fix');
      edits.push(item.reason ?? item.priorReason);
      const tree = trees.open(worktree, item.fixBase ?? item.witnessSha!, retry);
      writeFileSync(join(tree, plan.file), `${source}\ntype LocalProof = ${item.reworks};\n`);
      return fake.ops.edit(...args);
    },
    open: () => readPR(2), pr: readPR,
    review: () => {}, ready: () => { pr.isDraft = false; },
    gate: async (...[item, , current]: Parameters<typeof fake.ops.gate>) => {
      const sha = current.headRefOid;
      assert.equal(item.fixSha, sha);
      if (pushed.length) assert.equal(git(bare, 'rev-parse', `${sha}^`), pushed.at(-1));
      pushed.push(sha);
      const analysisId = `local-${pushed.length}`;
      return item.reworks < 2 ? { ok: false as const, sha, analysisId, detail: item.reworks ? 'Second gate rejected' : ' ' }
        : { ok: true as const, sha, analysisId };
    },
    merge: (number: number, sha: string) => {
      assert.equal(readPR(number).headRefOid, sha);
      git(target, 'merge', '--squash', sha);
      const merged = commit(target, 'example.ts', 'Local squash merge');
      push(target, merged, night);
      pr.state = 'MERGED';
    },
  };
  f.run.maxItems = 1;
  await f.loop({ snapshot: async () => ({ jobs: [{ ...job, plan }], sha: base, issues: 1 }),
    ask: async () => '',
    execute: (item, controls) => runOne(join(f.root, 'omega.sqlite'), new Machine(f.ledger, ops, item, night, f.emit, undefined, controls)),
  }).work();
  const saved = f.ledger.item(`${job.id}-retry`, day)!;
  assert.deepEqual(edits, ['First pass rejected', 'First pass rejected', 'Second gate rejected']);
  assert.equal(saved.reworks, 2);
  assert.equal(saved.status, 'merged');
  assert.equal(saved.pr, 2);
  assert.equal(saved.gatedSha, pushed[2]);
  assert.equal(saved.branchDeleted, true);
  assert.equal(remoteHead(retry), '');
  assert.equal(remoteHead(first), base);
  assert.equal(f.ledger.item(job.id, day)?.pr, 1);
  assert.equal(git(bare, 'rev-parse', `${night}^`), base);
  assert.equal(git(bare, 'rev-parse', `${night}^{tree}`), git(bare, 'rev-parse', `${pushed[2]}^{tree}`));
  assert.ok(!git(target, 'worktree', 'list', '--porcelain').includes(trees.path(worktree)));
  assert.equal(f.run.retries, 0);
});
