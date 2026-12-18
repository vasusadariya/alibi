import type { Clean } from './log.ts';
import type { Result } from './process.ts';

const limit = 2999;
export function evidence(text: string, clean: Clean, checkout?: string): string {
  const safe = clean(text);
  const relative = checkout ? safe.replaceAll(`${checkout}/`, '') : safe;
  const redacted = relative
    .replace(/(^|[\s('"`=:])(?:file:\/\/)?(?:\/(?!\/)|[a-z]:[\\/])[^\s'"`<>()[\]{},;]+/gim, '$1[local path]')
    .replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b((?:password|secret|api[_-]?key|(?:access[_-]?)?token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi, '$1[redacted]');
  return redacted.length > limit ? `${redacted.slice(0, limit - 1)}…` : redacted;
}

export function testFailure(result: Result): string {
  const lines = result.stdout.split(/\r?\n/);
  const failures: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const failed = /^\s*not ok \d+ - (.*)$/.exec(lines[index]);
    if (!failed) continue;
    const details: string[] = [];
    for (let next = index + 1; next < lines.length; next++) {
      const line = lines[next];
      if (/^\s*(?:(?:not )?ok \d+\b|\.\.\.|# Subtest:)/.test(line)) break;
      const diagnostic = /^\s*(?:error|message|code|expected|actual):\s*(.*)$/.exec(line);
      if (!diagnostic) continue;
      if (/^[|>][+-]?$/.test(diagnostic[1])) {
        const indent = line.match(/^\s*/)?.[0].length ?? 0;
        const block: string[] = [];
        while (next + 1 < lines.length && (lines[next + 1].match(/^\s*/)?.[0].length ?? 0) > indent) {
          block.push(lines[++next].trim());
        }
        if (block.length) details.push(block.join(' '));
      } else if (diagnostic[1]) details.push(diagnostic[1]);
    }
    failures.push([failed[1], ...details].join(': '));
  }
  const prefix = result.timedOut ? 'Test run timed out' : `Tests failed (exit ${result.code})`;
  return [prefix, ...(failures.length ? failures : [result.stderr.trim() || result.stdout.trim()])].filter(Boolean).join('\n');
}

export function compilerFailure(result: Result): string {
  return [result.timedOut ? 'Target typecheck timed out' : 'Target typecheck failed',
    result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}
