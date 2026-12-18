import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { within } from './config.ts';
import { itemId, planSchema } from './model.ts';
import type { Check, Issue, Plan } from './model.ts';

const swaps = new Map([
  ['===', '!=='], ['!==', '==='], ['&&', '||'], ['||', '&&'],
  ['<', '>='], ['>=', '<'], ['>', '<='], ['<=', '>'],
]);
export type Mutant = { start: number; end: number; replacement: string; label: string };
export type Inspection = { name: string; mutants: Mutant[]; source: string; reason?: string };

function functionBody(node: ts.Node): node is ts.FunctionLikeDeclaration & { body: ts.Node } {
  return ts.isFunctionLike(node) && 'body' in node && Boolean(node.body);
}

function nameOf(node: ts.FunctionLikeDeclaration, file: ts.SourceFile): string {
  if (node.name) return node.name.getText(file);
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    return parent.name.getText(file);
  }
  if (ts.isConstructorDeclaration(node) && ts.isClassLike(parent)) return `${parent.name?.text ?? '<class>'}.constructor`;
  return `<anonymous:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}>`;
}

function containingFunction(file: ts.SourceFile, line: number) {
  let found: (ts.FunctionLikeDeclaration & { body: ts.Node }) | undefined;
  const start = file.getPositionOfLineAndCharacter(line - 1, 0);
  const end = file.getLineStarts()[line] ?? file.end;
  function visit(node: ts.Node): void {
    if (node.getStart(file) >= end || node.end <= start) return;
    if (functionBody(node)) found = node;
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

function candidates(node: ts.Node, file: ts.SourceFile): Mutant[] {
  const mutants: Mutant[] = [];
  function add(span: ts.Node, replacement: string, label: string): void {
    const start = span.getStart(file);
    mutants.push({ start, end: span.end, replacement, label: `line ${file.getLineAndCharacterOfPosition(start).line + 1}: ${label}` });
  }
  function visit(child: ts.Node): void {
    if (child !== node && functionBody(child)) return;
    if (ts.isBinaryExpression(child)) {
      const original = child.operatorToken.getText(file);
      const replacement = swaps.get(original);
      if (replacement) add(child.operatorToken, replacement, `${original} → ${replacement}`);
    }
    if (ts.isIfStatement(child) || ts.isConditionalExpression(child)) {
      const condition = ts.isIfStatement(child) ? child.expression : child.condition;
      add(condition, `!(${condition.getText(file)})`, 'negate condition');
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return mutants.sort((a, b) => a.start - b.start || a.end - b.end);
}

export class UnsafeSourcePath extends Error {}

export function sourcePath(root: string, file: string): string {
  if (file.split('/').some(part => !part || part === '..' || part === '.') || /[\\\x00-\x1f]/.test(file)) {
    throw new UnsafeSourcePath('Invalid issue file path');
  }
  const path = resolve(root, file);
  if (!within(root, path) || realpathSync(path) !== path) throw new UnsafeSourcePath('Issue path escapes the worktree or is a symlink');
  return path;
}

export function inspect(root: string, issue: Pick<Issue, 'file' | 'line'> & { functionName?: string }): Inspection {
  const skipped = (reason: string): Inspection => ({ name: '—', mutants: [], source: '', reason });
  if (!issue.line) return skipped('Issue has no source line');
  if (!/\.ts$/i.test(issue.file)) return skipped('Only .ts source files are supported in v1');
  if (/(?:^|\/)(?:tests?|__tests__|__generated__|generated|dist|vendor)(?:\/|$)|\.(?:test|spec|gen|generated|d)\.ts$/i.test(issue.file)) {
    return skipped('Test or generated file');
  }
  const source = readFileSync(sourcePath(root, issue.file), 'utf8');
  if (/\b(?:@generated|automatically generated|auto-generated|do not edit)\b/i.test(source.split('\n').slice(0, 8).join('\n'))) {
    return skipped('Generated file');
  }
  const file = ts.createSourceFile(issue.file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let fn = issue.line <= file.getLineStarts().length ? containingFunction(file, issue.line) : undefined;
  if (issue.functionName) {
    const matches: NonNullable<typeof fn>[] = [];
    const expected = issue.functionName;
    function visit(node: ts.Node): void {
      if (functionBody(node) && nameOf(node, file) === expected) matches.push(node);
      ts.forEachChild(node, visit);
    }
    visit(file);
    fn = matches.length === 1 ? matches[0] : matches.find(match => match === fn);
  }
  if (!fn) return skipped('No matching TypeScript function');
  const mutants = candidates(fn.body, file);
  return { name: nameOf(fn, file), mutants, source, reason: mutants.length < 3 ? 'Fewer than 3 possible mutants' : undefined };
}

export function makePlan(issue: Issue, inspection: Inspection): Plan {
  return planSchema.parse({ itemId: itemId(issue.rule, issue.file, inspection.name), issueKey: issue.key,
    rule: issue.rule, file: issue.file, line: issue.line, functionName: inspection.name,
    risk: 'medium', preserve: `Preserve observable behavior of the flagged function on the old code. SonarQube finding: ${issue.message}` });
}

export async function mutationCheck(root: string, plan: Plan, run: () => Promise<{ caught: boolean }>): Promise<Check> {
  const info = inspect(root, plan);
  const { mutants, source } = info;
  if (info.reason) return { name: 'mutants', ok: false, detail: info.reason };
  const count = Math.min(mutants.length, 8);
  const file = sourcePath(root, plan.file);
  const survivors: string[] = [];
  try {
    for (let index = 0; index < count; index++) {
      const mutant = mutants[Math.round(index * (mutants.length - 1) / (count - 1))];
      writeFileSync(file, source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end));
      if (!(await run()).caught) survivors.push(mutant.label);
    }
  } finally { writeFileSync(file, source); }
  const caught = count - survivors.length;
  return { name: 'mutants', ok: caught * 5 >= count * 4,
    detail: `${caught} of ${count} caught${survivors.length ? `; survived: ${survivors.join(', ')}` : ''}` };
}
