import { basename } from 'node:path';
import type { Item } from './ledger.ts';

const ruleNames: ReadonlyMap<string, string> = new Map([
  ['typescript:S3358', 'Nested ternaries'],
  ['typescript:S3776', 'Complex functions'],
  ['typescript:S4624', 'Nested template literals'],
  ['typescript:S5869', 'Duplicate characters in regular expressions'],
  ['typescript:S6594', 'Regular expression matching with exec'],
  ['typescript:S6759', 'React prop types'],
  ['typescript:S7755', 'Indexing from the end with at'],
  ['typescript:S7758', 'Unicode code point access'],
  ['typescript:S8786', 'Excessive regular expression backtracking'],
]);

export const merged = (items: Item[]) => items.filter(item => item.status === 'merged');
export const droppedCount = (items: Item[]) => items.filter(item => item.status === 'dropped' && item.disposition !== 'blocked').length;
export const typeOnly = (item: Item) => item.plan?.proof === 'type-only' ||
  item.fixChecks?.some(check => check.name === 'emitted JavaScript' && check.ok) === true;

export function ruleHeading(item: Item): string {
  const rule = item.plan?.rule;
  if (!rule) return 'Other fixes';
  const text = ruleNames.get(rule) ?? (item.plan?.message?.trim() || item.plan?.findings?.[0]?.message.trim() || 'SonarQube finding');
  return `${text} (${rule.split(':').at(-1)})`;
}

function breaks(item: Item) {
  for (const [checks, stage] of [[item.fixChecks, 'recheck'], [item.witnessChecks, 'witness']] as const) {
    const detail = checks?.find(check => check.name === 'mutants' && check.ok)?.detail;
    const match = /^(\d+) of (\d+) caught\b/.exec(detail ?? '');
    if (match && Number(match[1]) <= Number(match[2])) return { survived: Number(match[2]) - Number(match[1]), total: Number(match[2]), stage };
  }
}

function changedLines(item: Item): number | undefined {
  // Historical rows store the independent final source/witness counts in the guard details.
  const counts = new Map<string, number>();
  for (const check of item.fixChecks ?? []) {
    if (!check.ok || !['fix diff guard', 'pin diff guard'].includes(check.name)) continue;
    const match = /\((\d+) changed lines\)$/.exec(check.detail);
    if (match) counts.set(check.name, Number(match[1]));
  }
  if (counts.size) return [...counts.values()].reduce((a, b) => a + b, 0);
}

const riskOrder = { low: 1, medium: 2, high: 3 };
export const reviewShortlistSize = 6;

export function rankedPRs(items: Item[]) {
  const ranked = merged(items).flatMap(item => {
    if (!item.pr || !item.prUrl) return [];
    const types = typeOnly(item);
    const check = types ? undefined : breaks(item);
    const risk = item.plan?.risk;
    const lines = changedLines(item);
    const fn = item.plan?.functionName;
    const target = fn && fn !== '<anonymous>' && fn !== item.plan?.file ? fn : item.plan?.file && basename(item.plan.file);
    const change = types ? 'Type-only change' : item.plan ? 'Changed logic' : 'Merged fix';
    const reasons = [target ? `${change} in ${target}` : change];
    if (check) reasons.push(`${check.survived} of ${check.total} deliberate breaks survived${check.stage === 'witness' ? ' in the original witness check' : ''}`);
    if (risk) reasons.push(`${risk} planner risk`);
    if (lines !== undefined) reasons.push(`${lines} changed ${lines === 1 ? 'line' : 'lines'}`);
    return [{ pr: item.pr, url: item.prUrl, why: reasons.join('; '), typeOnly: types,
      breaks: check, risk, changedLines: lines, file: item.plan?.file, kind: item.plan?.rule }];
  }).sort((a, b) => Number(a.typeOnly) - Number(b.typeOnly) || (b.breaks?.survived ?? 0) - (a.breaks?.survived ?? 0) ||
    (b.risk ? riskOrder[b.risk] : 0) - (a.risk ? riskOrder[a.risk] : 0) || (b.changedLines ?? -1) - (a.changedLines ?? -1) || a.pr - b.pr);
  const seen = new Set<number>();
  return ranked.filter(({ pr }) => {
    if (seen.has(pr)) return false;
    seen.add(pr);
    return true;
  });
}
