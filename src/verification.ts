import { hash, witnessPath, type Check, type Plan } from './model.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { inspect, mutationCheck, sourcePath } from './mutate.ts';
import { guard, guardFinalDiff, inspectDiff } from './guard.ts';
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

export function coveredFunction(lcov: string, root: string, target: string,
  lines: { start: number; end: number; declaration?: number }, name?: string): boolean {
  for (const record of lcov.split(/^end_of_record\r?$/m)) {
    const file = /^SF:(.+)$/m.exec(record)?.[1];
    if (!file || resolve(root, file) !== resolve(root, target)) continue;
    const hit = [...record.matchAll(/^DA:(\d+),(\d+)(?:,|$)/gm)]
      .some(([, line, count]) => +line >= lines.start && +line <= lines.end && +count > 0);
    if (!hit) continue;
    // Loading a module can hit the declaration line without ever calling the function.
    const declared = [...record.matchAll(/^FN:(\d+),(?:\d+,)?([^\r\n]+)$/gm)]
      .some(([, line, label]) => +line === lines.declaration && label === name);
    if (!declared || [...record.matchAll(/^FNDA:(\d+),([^\r\n]+)$/gm)]
      .some(([, count, label]) => label === name && +count > 0)) return true;
  }
  return false;
}

function copiedSource(witness: string, original: string): boolean {
  const parser = (text: string) => ts.createSourceFile('proof.ts', text, ts.ScriptTarget.Latest, true);
  const tokens = (text: string) => {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
    const output: string[] = [];
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) output.push(scanner.getTokenText());
    return JSON.stringify(output);
  };
  const source = parser(original);
  const bodies = new Set<string>();
  const collect = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && 'body' in node && node.body) bodies.add(tokens(node.body.getText(source)));
    ts.forEachChild(node, collect);
  };
  collect(source);
  const file = parser(witness);
  const check = (node: ts.Node): boolean => {
    const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0] : undefined;
    if (specifier && ts.isStringLiteralLike(specifier) && ['vm', 'node:vm'].includes(specifier.text)) return true;
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) &&
        ['eval', 'Function'].includes(node.expression.text)) return true;
    if (ts.isFunctionLike(node) && 'body' in node && node.body && bodies.has(tokens(node.body.getText(file)))) return true;
    return ts.forEachChild(node, check) ?? false;
  };
  return check(file);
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
    const target = plan.proof !== 'type-only' ? inspect(root, { ...plan, column: plan.findings?.[0]?.column }) : undefined;
    if (witness && target && copiedSource(readFileSync(sourcePath(root, witness), 'utf8'), target.source)) {
      return [{ name: 'real source', ok: false, detail: 'Do not evaluate copied source; import the real module and exercise its exported callers' }];
    }
    const checks: Check[] = witness ? [this.runner.typecheck(root, witness)] : [];
    if (checks.some(check => !check.ok)) return checks;
    const folder = plan.proof !== 'type-only' ? mkdtempSync(join(tmpdir(), 'alibi-proof-')) : undefined;
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const lcov = attempt === 1 && folder ? join(folder, 'proof.lcov') : undefined;
        const check = await this.runner.tests(root, witness, lcov);
        checks.push({ ...check, name: `old code test ${attempt}` });
        if (!check.ok) return checks;
        if (lcov) {
          const lines = target?.lines;
          const ok = !!lines && coveredFunction(readFileSync(lcov, 'utf8'), root, plan.file, lines, target?.name);
          checks.push({ name: 'real source coverage', ok, detail: ok ? 'Hit the flagged function in its real file'
            : 'No coverage hits inside the flagged function in its real file; exercise it through the real module' });
          if (!ok) return checks;
        }
      }
    } finally { if (folder) rmSync(folder, { recursive: true, force: true }); }
    if (plan.proof !== 'type-only') checks.push(await this.mutants(sha, plan, witness));
    return checks;
  }
  async recheck(root: string, item: Item, plan: Plan, lcov: string): Promise<Check[]> {
    const witness = witnessPath(plan);
    const typeOnly = plan.proof === 'type-only';
    const checks = [guard(inspectDiff(root, item.witnessSha!), 'fix', plan.file, witness)];
    if (!typeOnly || item.witnessHash) checks.unshift(unchanged(root, item, plan));
    const total = inspectDiff(root, item.base!);
    for (const check of guardFinalDiff(total.paths, file => inspectDiff(root, item.base!, file), plan.file, witness)) {
      const prior = checks.findIndex(candidate => candidate.name === check.name);
      if (prior === -1) checks.push(check);
      else if (checks[prior].ok) checks[prior] = check;
    }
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
    checks.push(await this.runner.tests(root, undefined, lcov), this.runner.typecheck(root, item.witnessHash ? witness : undefined));
    if (!typeOnly && checks.every(check => check.ok)) {
      checks.push(await this.mutants(item.witnessSha!, plan, item.witnessHash ? witness : undefined, item.fixBlob));
    }
    return checks;
  }
}
