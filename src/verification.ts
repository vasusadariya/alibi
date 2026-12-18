import type { Check, Plan } from './model.ts';
import { witnessPath } from './model.ts';
import { hash } from './model.ts';
import { readFileSync } from 'node:fs';
import { mutationCheck, sourcePath } from './mutate.ts';
import { guard, inspectDiff } from './guard.ts';
import type { Checks } from './checks.ts';
import { restoreBlob } from './git.ts';
import type { Trees } from './git.ts';
import type { Item } from './ledger.ts';

export function witnessHash(root: string, plan: Plan): string {
  return hash(readFileSync(sourcePath(root, witnessPath(plan))));
}

export function unchanged(root: string, item: Item, plan: Plan): Check {
  let ok = false;
  try {
    ok = item.witnessHash ? witnessHash(root, plan) === item.witnessHash
      : Boolean(item.existingChecks?.length && item.existingChecks.every(check => check.ok));
  }
  catch { /* A missing, moved or unsafe witness fails the check. */ }
  return { name: 'witness hash', ok, detail: ok ? 'Witness unchanged (or existing tests used)' : 'Witness file changed' };
}

export class Verification {
  readonly trees: Trees;
  readonly runner: Checks;
  readonly name: (plan: Plan) => string;
  constructor(trees: Trees, runner: Checks, name = (plan: Plan) => plan.itemId) {
    this.trees = trees; this.runner = runner; this.name = name;
  }
  private async mutants(sha: string, plan: Plan, witness?: string, blob?: string): Promise<Check> {
    const name = `${this.name(plan)}-mutants`;
    const root = this.trees.open(name, sha);
    try {
      const original = blob ? readFileSync(sourcePath(root, plan.file), 'utf8') : undefined;
      if (blob) restoreBlob(root, plan.file, blob);
      return await mutationCheck(root, plan, () => this.runner.tests(root, witness), original);
    } finally { this.trees.close(name); }
  }
  async prove(root: string, sha: string, plan: Plan, witness?: string): Promise<Check[]> {
    const checks: Check[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const check = await this.runner.tests(root, witness);
      checks.push({ ...check, name: `old code test ${attempt}` });
      if (!check.ok) return checks;
    }
    checks.push(await this.mutants(sha, plan, witness));
    return checks;
  }
  async recheck(root: string, item: Item, plan: Plan, lcov: string): Promise<Check[]> {
    const witness = witnessPath(plan);
    const checks = [unchanged(root, item, plan), guard(inspectDiff(root, item.witnessSha!), 'fix', plan.file, witness)];
    const total = inspectDiff(root, item.base!);
    checks.push({ name: 'total diff', ok: total.lines <= 200, detail: `${total.lines} changed lines (limit: 200)` });
    if (checks.some(check => !check.ok)) return checks;
    if (item.witnessHash) checks.push(await this.runner.tests(root, witness));
    checks.push(await this.runner.tests(root, undefined, lcov), this.runner.typecheck(root));
    if (checks.every(check => check.ok)) {
      checks.push(await this.mutants(item.witnessSha!, plan, item.witnessHash ? witness : undefined, item.fixBlob));
    }
    return checks;
  }
}
