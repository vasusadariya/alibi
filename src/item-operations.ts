import type { Check, Plan, PR } from './model.ts';
import { itemBranch, witnessPath } from './model.ts';
import type { Item } from './ledger.ts';
import type { Clean } from './log.ts';
import { cleanHead, commit, deleteJobBranch, fileBlob, git, push, restoreBlob, Trees } from './git.ts';
import { GitHub } from './github.ts';
import { guard, inspectDiff } from './guard.ts';
import type { Gate, Sonar } from './sonar.ts';
import type { Checks } from './checks.ts';
import { prompt, tirion } from './tirion.ts';
import type { Edit } from './tirion.ts';
import { Verification, witnessHash } from './verification.ts';
import { prReview } from './pr-review.ts';

export interface Ops {
  githubHealth?(): boolean;
  sonarHealth?(): Promise<boolean>;
  tirionHealth?(plan: Plan): Promise<boolean>;
  prepare(item: Item, plan: Plan): void;
  existing(item: Item, plan: Plan): Promise<Check[]>;
  edit(stage: 'pin' | 'fix', item: Item, plan: Plan): Promise<Edit>;
  validate(stage: 'pin' | 'fix', item: Item, plan: Plan): Check;
  pinCommit(plan: Plan): { sha: string; hash: string };
  snapshot(plan: Plan): string;
  fixCommit(item: Item, plan: Plan): string;
  prove(item: Item, plan: Plan): Promise<Check[]>;
  recheck(item: Item, plan: Plan): Promise<Check[]>;
  push(item: Item, plan: Plan): void;
  open(item: Item, plan: Plan): PR;
  review(item: Item, plan: Plan, pr: PR): void;
  clearRejection(number: number): void;
  draft(pr: PR): void;
  pr(number: number): PR;
  gate(item: Item, plan: Plan, pr: PR): Promise<Gate>;
  reject(pr: PR): void;
  ready(number: number): void;
  merge(number: number, sha: string, item: Item, plan: Plan): void;
  refresh(item: Item): Promise<boolean | Record<string, boolean>>;
  deleteBranch?(plan: Plan, sha: string): boolean;
  close(plan: Plan): void;
}

export function operations(deps: {
  trees: Trees; github: GitHub; checks: Checks; sonar: Sonar; night: string; project: string;
  lcov: (id: string) => string; refresh: (item: Item) => Promise<boolean | Record<string, boolean>>; clean: Clean;
  date: string; tirionTimeout?: () => number;
}): Ops {
  const { trees, github, checks, sonar, night } = deps;
  const suffix = (plan: Plan) => `${plan.itemId}${plan.retry ? '-retry' : ''}`;
  const name = (plan: Plan) => `${deps.date}-${suffix(plan)}`;
  const branch = (plan: Plan) => itemBranch(plan, deps.date);
  const verifier = new Verification(trees, checks, name);
  const path = (plan: Plan) => trees.path(name(plan));
  const expected = (stage: 'pin' | 'fix', item: Item) => stage === 'pin' ? item.pinBase ?? item.base! : item.fixBase ?? item.witnessSha!;
  const withFix = (item: Item, plan: Plan, blob: string | undefined) => {
    const root = trees.open(name(plan), expected('fix', item), branch(plan));
    if (blob) restoreBlob(root, plan.file, blob);
    return root;
  };
  return {
    githubHealth: () => github.health(),
    sonarHealth: () => sonar.health(),
    async tirionHealth(plan) {
      const probe = await tirion(path(plan), 'Reply only ALIBI_OK. Do not use tools, read files, or make changes.', 30, true);
      return probe.code === 0 && probe.receipt?.outcome.status === 'completed';
    },
    prepare: (item, plan) => { trees.open(name(plan), item.base!, branch(plan)); },
    existing: (item, plan) => verifier.prove(trees.open(name(plan), item.base!, branch(plan)), item.base!, plan),
    edit: (stage, item, plan) => {
      const root = stage === 'fix' ? withFix(item, plan, item.fixBaseBlob) : trees.open(name(plan), expected(stage, item), branch(plan));
      return tirion(root, deps.clean(prompt(stage, plan, item.reason ?? item.priorReason, item.advice)), deps.tirionTimeout?.(), false, [plan.file, witnessPath(plan)]);
    },
    validate(stage, item, plan) {
      const root = path(plan);
      const base = expected(stage, item);
      const witness = witnessPath(plan);
      if (git(root, 'rev-parse', 'HEAD') !== base) return { name: 'Tirion diff', ok: false, detail: 'Tirion moved HEAD' };
      const check = guard(inspectDiff(root, base), stage, stage === 'pin' ? witness : plan.file, witness);
      if (check.ok && stage === 'fix' && item.fixBaseBlob === fileBlob(root, plan.file)) {
        return { name: check.name, ok: false, detail: 'No expected diff from the previous attempt' };
      }
      return check;
    },
    pinCommit(plan) {
      const root = path(plan);
      const hash = witnessHash(root, plan);
      return { sha: commit(root, witnessPath(plan), `Alibi witness: ${plan.itemId}`), hash };
    },
    snapshot: plan => fileBlob(path(plan), plan.file, true),
    fixCommit(item, plan) {
      const parent = item.fixBase ?? item.priorFixHead;
      const root = parent ? trees.open(name(plan), parent, branch(plan)) : withFix(item, plan, item.fixBlob);
      const paths = [plan.file];
      if (parent && item.priorFixHead && !item.fixBase) {
        const witness = witnessPath(plan);
        git(root, '--literal-pathspecs', 'restore', `--source=${item.witnessSha!}`, '--worktree', '--', witness);
        paths.push(witness);
      }
      if (parent) restoreBlob(root, plan.file, item.fixBlob!);
      const sha = commit(root, paths, `Alibi fix: ${plan.itemId}`);
      if (git(root, 'rev-parse', `${sha}:${plan.file}`) !== item.fixBlob) throw new Error('Committed file differs from the verified fix');
      if (item.witnessHash && witnessHash(root, plan) !== item.witnessHash) throw new Error('Committed witness differs from the verified test');
      return sha;
    },
    prove: (item, plan) => verifier.prove(trees.open(name(plan), item.witnessSha!, branch(plan)), item.witnessSha!, plan, witnessPath(plan)),
    recheck: (item, plan) => verifier.recheck(withFix(item, plan, item.fixBlob), item, plan, deps.lcov(suffix(plan))),
    push(item, plan) {
      const root = trees.open(name(plan), item.fixSha!, branch(plan));
      push(root, cleanHead(root), branch(plan));
    },
    open: (item, plan) => github.open(branch(plan), night, prReview(deps.project, night, item, plan, deps.clean)),
    review: (item, plan, pr) => github.update(pr.number, prReview(deps.project, night, item, plan, deps.clean)),
    clearRejection: number => github.clearRejection(number),
    draft: pr => github.draft(pr),
    pr: number => github.view(number),
    gate: (item, plan, pr) => sonar.gate(path(plan), item.fixSha!, pr, deps.lcov(suffix(plan)), { base: item.base!, file: plan.file }),
    reject: pr => github.reject(pr),
    ready: number => github.ready(number),
    merge: (number, sha, item, plan) => github.merge(number, sha, prReview(deps.project, night, item, plan, deps.clean)),
    refresh: deps.refresh,
    deleteBranch: (plan, sha) => deleteJobBranch(trees.target, branch(plan), sha),
    close: plan => { trees.close(`${name(plan)}-mutants`); trees.close(name(plan)); },
  };
}
