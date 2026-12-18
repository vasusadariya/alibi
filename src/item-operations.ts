import type { Check, Plan, PR } from './model.ts';
import { itemBranch, witnessPath } from './model.ts';
import type { Item } from './ledger.ts';
import type { Clean } from './log.ts';
import { cleanHead, commit, fileBlob, git, push, restoreBlob, Trees } from './git.ts';
import { GitHub } from './github.ts';
import { guard, inspectDiff } from './guard.ts';
import type { Gate, Sonar } from './sonar.ts';
import type { Checks } from './checks.ts';
import { prompt, tirion } from './tirion.ts';
import type { Edit } from './tirion.ts';
import { Verification, witnessHash } from './verification.ts';
import { prReview } from './pr-review.ts';

export interface Ops {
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
  merge(number: number, sha: string): void;
  refresh(item: Item): Promise<boolean>;
  close(plan: Plan): void;
}

export function operations(deps: {
  trees: Trees; github: GitHub; checks: Checks; sonar: Sonar; night: string; project: string;
  lcov: (id: string) => string; refresh: (key: string) => Promise<boolean>; clean: Clean;
}): Ops {
  const { trees, github, checks, sonar, night } = deps;
  const verifier = new Verification(trees, checks);
  const path = (plan: Plan) => trees.path(plan.itemId);
  const expected = (stage: 'pin' | 'fix', item: Item) => stage === 'pin' ? item.base! : item.fixBase ?? item.witnessSha!;
  const withFix = (item: Item, plan: Plan, blob: string | undefined) => {
    const root = trees.open(plan.itemId, expected('fix', item), itemBranch(plan));
    if (blob) restoreBlob(root, plan.file, blob);
    return root;
  };
  return {
    prepare: (item, plan) => { trees.open(plan.itemId, item.base!, itemBranch(plan)); },
    existing: (item, plan) => verifier.prove(trees.open(plan.itemId, item.base!, itemBranch(plan)), item.base!, plan),
    edit: (stage, item, plan) => {
      const root = stage === 'fix' ? withFix(item, plan, item.fixBaseBlob) : trees.open(plan.itemId, item.base!, itemBranch(plan));
      return tirion(root, deps.clean(prompt(stage, plan, item.reason)));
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
      const root = withFix(item, plan, item.fixBlob);
      const sha = commit(root, plan.file, `Alibi fix: ${plan.itemId}`);
      if (git(root, 'rev-parse', `${sha}:${plan.file}`) !== item.fixBlob) throw new Error('Committed file differs from the verified fix');
      return sha;
    },
    prove: (item, plan) => verifier.prove(trees.open(plan.itemId, item.witnessSha!, itemBranch(plan)), item.witnessSha!, plan, witnessPath(plan)),
    recheck: (item, plan) => verifier.recheck(withFix(item, plan, item.fixBlob), item, plan, deps.lcov(plan.itemId)),
    push(item, plan) {
      const root = trees.open(plan.itemId, item.fixSha!, itemBranch(plan));
      push(root, cleanHead(root), itemBranch(plan));
    },
    open: (item, plan) => github.open(itemBranch(plan), night, prReview(deps.project, night, item, plan, deps.clean)),
    review: (item, plan, pr) => github.update(pr.number, prReview(deps.project, night, item, plan, deps.clean)),
    clearRejection: number => github.clearRejection(number),
    draft: pr => github.draft(pr),
    pr: number => github.view(number),
    gate: (item, plan, pr) => sonar.gate(path(plan), item.fixSha!, pr, deps.lcov(plan.itemId)),
    reject: pr => github.reject(pr),
    ready: number => github.ready(number),
    merge: (number, sha) => github.merge(number, sha),
    refresh: item => deps.refresh(item.issueKey),
    close: plan => { trees.close(`${plan.itemId}-mutants`); trees.close(plan.itemId); },
  };
}
