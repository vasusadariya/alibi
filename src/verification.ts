import { hash, witnessPath, type Check, type Plan } from './model.ts';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type ts from 'typescript';
import { mutationCheck, sourcePath } from './mutate.ts';
import { guard, inspectDiff } from './guard.ts';
import type { Checks } from './checks.ts';
import { restoreBlob } from './git.ts';
import type { Trees } from './git.ts';
import type { Item } from './ledger.ts';
import { checked, command } from './process.ts';
import { sameEmit } from './type-proof.ts';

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
    if (plan.proof !== 'type-only') checks.push(await this.mutants(sha, plan, witness));
    return checks;
  }
  async recheck(root: string, item: Item, plan: Plan, lcov: string): Promise<Check[]> {
    const witness = witnessPath(plan);
    const typeOnly = plan.proof === 'type-only';
    const checks = [guard(inspectDiff(root, item.witnessSha!), 'fix', plan.file, witness)];
    if (!typeOnly || item.witnessHash) checks.unshift(unchanged(root, item, plan));
    const total = inspectDiff(root, item.base!);
    checks.push({ name: 'total diff', ok: total.lines <= 200, detail: `${total.lines} changed lines (limit: 200)` });
    if (checks.some(check => !check.ok)) return checks;
    if (typeOnly) {
      // Use stdout as-is: trimming original source can change emitted copyright/comments.
      const original = command('git', ['-C', root, 'cat-file', 'blob', `${item.base!}:${plan.file}`], root);
      checked(original, 'Read original source for emit proof');
      let proof: Check;
      try {
        const compiler = createRequire(join(root, 'package.json'))(join(root, 'node_modules', 'typescript', 'lib', 'typescript.js')) as typeof ts;
        proof = sameEmit(root, plan.file, original.stdout, compiler);
      } catch {
        proof = { name: 'emitted JavaScript', ok: false, detail: 'Could not compare output with the target TypeScript compiler' };
      }
      checks.push(proof);
      if (!proof.ok) return checks;
    }
    if (item.witnessHash) checks.push(await this.runner.tests(root, witness));
    checks.push(await this.runner.tests(root, undefined, lcov), this.runner.typecheck(root));
    if (!typeOnly && checks.every(check => check.ok)) {
      checks.push(await this.mutants(item.witnessSha!, plan, item.witnessHash ? witness : undefined, item.fixBlob));
    }
    return checks;
  }
}
