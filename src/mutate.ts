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
  const excludedDirectory = /(?:^|\/)(?:tests?|__tests__|__generated__|generated|dist|vendor)(?:\/|$)/i;
  const excludedSuffix = /\.(?:test|spec|gen|generated|d)\.ts$/i;
  if (excludedDirectory.test(issue.file) || excludedSuffix.test(issue.file)) {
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
    risk: 'medium', preserve: 'Preserve observable behavior of the flagged function on the old code.', message: issue.message });
}

type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };

// Source lines identify the original issue only; lexical context identifies functions after edits.
function functionIndex(file: ts.SourceFile): Map<string, Fn> {
  const index = new Map<string, Fn>();
  const occurrences = new Map<string, number>();
  function visit(node: ts.Node, scope: string): void {
    if (functionBody(node)) {
      let name = nameOf(node, file);
      if (name.startsWith('<anonymous:')) {
        const parent = node.parent;
        name = ts.isCallExpression(parent)
          ? `<callback:${parent.expression.getText(file)}:${parent.arguments.findIndex(arg => arg === node)}>`
          : `<anonymous kind=${parent.kind}>`;
      }
      const member = ts.isClassLike(node.parent) ? node.parent.name?.text : undefined;
      const prefix = JSON.stringify([scope, member, name]);
      const ordinal = occurrences.get(prefix) ?? 0;
      occurrences.set(prefix, ordinal + 1);
      scope = `${prefix}:${ordinal}`;
      index.set(scope, node);
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(file, '');
  return index;
}

export function refactoredMutants(plan: Plan, original: string, updated: string): Mutant[] {
  const parse = (source: string) => ts.createSourceFile(plan.file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const before = parse(original);
  const after = parse(updated);
  const originalFn = containingFunction(before, plan.line);
  const old = functionIndex(before);
  let originalMatch: Fn | undefined;
  const current = functionIndex(after);
  if (originalFn) {
    const key = [...old].find(([, node]) => node === originalFn)?.[0];
    const relocated = [...current.values()].filter(node => node.getText(after) === originalFn.getText(before));
    originalMatch = relocated.length === 1 ? relocated[0] : key !== undefined ? current.get(key) : undefined;
  }
  return [...current].flatMap(([key, node]) => {
    const previous = old.get(key);
    if (node === originalMatch || previous?.getText(before) !== node.getText(after)) return candidates(node.body, after);
    return [];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
}

export async function mutationCheck(root: string, plan: Plan, run: () => Promise<{ caught: boolean }>, original?: string): Promise<Check> {
  const file = sourcePath(root, plan.file);
  const source = readFileSync(file, 'utf8');
  const old = original === undefined ? inspect(root, plan) : undefined;
  if (old?.reason) return { name: 'mutants', ok: false, detail: old.reason };
  const mutants = old?.mutants ?? refactoredMutants(plan, original!, source);
  if (mutants.length < 3) return { name: 'mutants', ok: true,
    detail: `Mutation recheck skipped: ${mutants.length} possible mutants after the fix (need 3); relying on the unchanged witness and passing full suite` };
  const count = Math.min(mutants.length, 8);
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
