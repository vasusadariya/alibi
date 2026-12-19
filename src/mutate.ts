import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { within } from './config.ts';
import { itemId, planSchema } from './model.ts';
import type { Check, Issue, Plan } from './model.ts';

const swaps = new Map([
  ['===', '!=='], ['!==', '==='], ['&&', '||'], ['||', '&&'],
  ['<', '>='], ['>=', '<'], ['>', '<='], ['<=', '>'], ['+', '-'], ['-', '+'],
]);
export type Mutant = { start: number; end: number; replacement: string; label: string };
export type Inspection = { name: string; identity?: string; mutants: Mutant[]; source: string; lines?: { start: number; end: number; declaration: number }; reason?: string; proof?: 'type-only' };
const typeOnlyRules = new Set(['typescript:S6759']);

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
  return '<anonymous>';
}

function containingFunction(file: ts.SourceFile, line: number, column?: number) {
  let found: (ts.FunctionLikeDeclaration & { body: ts.Node }) | undefined;
  const lineStart = file.getPositionOfLineAndCharacter(line - 1, 0);
  const lineEnd = file.getLineStarts()[line] ?? file.end;
  const exact = column !== undefined && lineStart + column < lineEnd;
  const start = exact ? lineStart + column : lineStart;
  const end = exact ? start + 1 : lineEnd;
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
    if (child !== node && (functionBody(child) || ts.isTypeNode(child))) return;
    const returned = ts.isReturnStatement(child) ? child.expression : child === node && !ts.isBlock(child) && ts.isExpression(child) ? child : undefined;
    if (returned) {
      if (returned.kind !== ts.SyntaxKind.NullKeyword) add(returned, 'null', 'return null');
      if (!ts.isStringLiteral(returned) || returned.text !== '') add(returned, '""', 'return empty string');
    }
    if (ts.isNumericLiteral(child) && (!('name' in child.parent) || child.parent.name !== child)) {
      const value = Number(child.text);
      if (Number.isFinite(value) && value + 1 !== value) add(child, String(value + 1), 'increase number by 1');
    }
    if (child.kind === ts.SyntaxKind.TrueKeyword || child.kind === ts.SyntaxKind.FalseKeyword) {
      const value = child.kind === ts.SyntaxKind.TrueKeyword ? 'false' : 'true';
      add(child, value, `flip boolean to ${value}`);
    }
    if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)) {
      const { expression: receiver, name } = child.expression;
      const followedByCall = ts.isPropertyAccessExpression(child.parent) && ts.isCallExpression(child.parent.parent)
        && child.parent.parent.expression === child.parent;
      if (['replace', 'trim', 'toLowerCase'].includes(name.text) && (ts.isCallExpression(receiver) || followedByCall)) {
        add(child, `(${receiver.getText(file)})`, `remove .${name.text}()`);
      }
    }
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

export function inspect(root: string, issue: Pick<Issue, 'file' | 'line' | 'column'> & Partial<Pick<Issue, 'rule'>> & { functionName?: string; functionId?: string }): Inspection {
  const skipped = (reason: string): Inspection => ({ name: '—', mutants: [], source: '', reason });
  const typeOnly = typeOnlyRules.has(issue.rule ?? '');
  if (!issue.line && !typeOnly) return skipped('Issue has no source line');
  if (!(typeOnly ? /\.tsx?$/i : /\.ts$/i).test(issue.file)) return skipped('Only .ts source files are supported in v1');
  const excludedDirectory = /(?:^|\/)(?:tests?|__tests__|__generated__|generated|dist|vendor)(?:\/|$)/i;
  const excludedSuffix = /\.(?:test|spec|gen|generated|d)\.tsx?$/i;
  if (excludedDirectory.test(issue.file) || excludedSuffix.test(issue.file)) {
    return skipped('Test or generated file');
  }
  const source = readFileSync(sourcePath(root, issue.file), 'utf8');
  if (/\b(?:@generated|automatically generated|auto-generated|do not edit)\b/i.test(source.split('\n').slice(0, 8).join('\n'))) {
    return skipped('Generated file');
  }
  if (typeOnly) return { name: issue.file, identity: 'type-only:file', mutants: [], source: '', proof: 'type-only' };
  const file = ts.createSourceFile(issue.file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let fn = issue.line && issue.line <= file.getLineStarts().length ? containingFunction(file, issue.line, issue.column) : undefined;
  const index = functionIndex(file);
  if (issue.functionId) fn = index.get(issue.functionId);
  else if (issue.functionName) {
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
  return { name: nameOf(fn, file), identity: indexKey(index, fn), mutants, source: fn.getText(file),
    lines: { start: file.getLineAndCharacterOfPosition(fn.body.getStart(file)).line + 1,
      end: file.getLineAndCharacterOfPosition(fn.body.end - 1).line + 1,
      declaration: file.getLineAndCharacterOfPosition(fn.getStart(file)).line + 1 },
    reason: mutants.length < 3 ? 'Fewer than 3 possible mutants' : undefined };
}

export function makePlan(issue: Issue, inspection: Inspection, findings = [issue]): Plan {
  return planSchema.parse({ itemId: itemId(issue.rule, issue.file, inspection.identity ?? inspection.name), issueKey: issue.key,
    functionId: inspection.identity, findings, proof: inspection.proof,
    rule: issue.rule, file: issue.file, line: issue.line ?? 1, functionName: inspection.name,
    risk: 'medium', preserve: inspection.proof ? 'Preserve all emitted JavaScript for the existing file inputs and outputs.'
      : 'Preserve observable behavior of the flagged function on the old code.', message: issue.message });
}

type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };

function indexKey(index: Map<string, Fn>, fn: Fn): string | undefined {
  return [...index].find(([, node]) => node === fn)?.[0];
}

function functionSlot(node: Fn, file: ts.SourceFile): string {
  const name = nameOf(node, file);
  if (name !== '<anonymous>') return `${node.kind}:${name}`;
  const parent = node.parent;
  return ts.isCallExpression(parent)
    ? `callback:${parent.expression.getText(file).replace(/\s+/g, '')}:${parent.arguments.indexOf(node as ts.Expression)}`
    : `anonymous:${parent.kind}`;
}

// Source lines locate findings; lexical scope and sibling slots identify functions.
function functionIndex(file: ts.SourceFile): Map<string, Fn> {
  const index = new Map<string, Fn>();
  const occurrences = new Map<string, number>();
  function visit(node: ts.Node, scope: string): void {
    if (functionBody(node)) {
      const prefix = `${scope}/${JSON.stringify(functionSlot(node, file))}`;
      const ordinal = occurrences.get(prefix) ?? 0;
      occurrences.set(prefix, ordinal + 1);
      scope = `${prefix}:${ordinal}`;
      index.set(scope, node);
    }
    if (ts.isClassLike(node) || ts.isModuleDeclaration(node)) {
      scope = `${scope}/${node.kind}:${node.name?.getText(file) ?? '<anonymous>'}`;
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
  const old = functionIndex(before);
  const originalFn = plan.functionId ? old.get(plan.functionId) : containingFunction(before, plan.line);
  let originalMatch: Fn | undefined;
  const current = functionIndex(after);
  if (originalFn) {
    const key = indexKey(old, originalFn);
    const relocated = [...current.values()].filter(node => node.getText(after) === originalFn.getText(before));
    if (relocated.length === 1) originalMatch = relocated[0];
    else if (key !== undefined) originalMatch = current.get(key);
  }
  return [...current].flatMap(([key, node]) => {
    const previous = old.get(key);
    if (node === originalMatch || previous?.getText(before) !== node.getText(after)) return candidates(node.body, after);
    return [];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
}

export async function mutationCheck(root: string, plan: Plan, run: () => Promise<{ caught: boolean; unavailable?: boolean; detail?: string }>, original?: string): Promise<Check> {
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
      const result = await run();
      if (result.unavailable) return { name: 'mutants', ok: false, detail: result.detail ?? 'Tests unavailable for mutant' };
      if (!result.caught) survivors.push(mutant.label);
    }
  } finally { writeFileSync(file, source); }
  const caught = count - survivors.length;
  const survived = survivors.length ? `; survived: ${survivors.join(', ')}` : '';
  return { name: 'mutants', ok: caught * 5 >= count * 4, detail: `${caught} of ${count} caught${survived}` };
}
