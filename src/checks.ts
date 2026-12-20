import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { checkEnvFiles, childEnv } from './config.ts';
import type { Config } from './config.ts';
import type { Check } from './model.ts';
import { command, testCommand } from './process.ts';
import { compilerFailure, evidence, testFailure } from './evidence.ts';
import type { Clean } from './log.ts';

const radarScripts = z.object({ scripts: z.object({
  test: z.literal('tsx --test --test-concurrency=1 tests/*.test.ts'),
  typecheck: z.literal('tsc --noEmit'),
}) });

function digitsBefore(text: string, end: number): number {
  let at = end;
  while (at > 0 && text.charCodeAt(at - 1) >= 48 && text.charCodeAt(at - 1) <= 57) at--;
  return at;
}

function locationStart(line: string, end: number, separator: string, opening: string): number {
  const column = digitsBefore(line, end);
  if (column === end || line[column - 1] !== separator) return -1;
  const row = digitsBefore(line, column - 1);
  return row < column - 1 && line[row - 1] === opening ? row - 1 : -1;
}

function compilerDiagnosticFile(line: string): string | undefined {
  const marker = 'error TS';
  for (let at = line.indexOf(marker); at !== -1; at = line.indexOf(marker, at + marker.length)) {
    if (at === 0 || !/\s/.test(line[at - 1])) continue;
    let end = at;
    while (end > 0 && /\s/.test(line[end - 1])) end--;
    let start = -1;
    if (line[end - 2] === ')' && line[end - 1] === ':') {
      start = locationStart(line, end - 2, ',', '(');
    } else if (line[end - 1] === '-' && end >= 2 && /\s/.test(line[end - 2])) {
      let locationEnd = end - 1;
      while (locationEnd > 0 && /\s/.test(line[locationEnd - 1])) locationEnd--;
      start = locationStart(line, locationEnd, ':', ':');
    }
    if (start <= 0) continue;
    const code = at + marker.length;
    let codeEnd = code;
    while (line.charCodeAt(codeEnd) >= 48 && line.charCodeAt(codeEnd) <= 57) codeEnd++;
    if (codeEnd > code && line[codeEnd] === ':') return line.slice(0, start);
  }
}

export function hasCompilerDiagnostic(text: string, root: string, witness: string): boolean {
  const expected = resolve(root, witness);
  return stripVTControlCharacters(text).split(/\r?\n/).some(line => {
    const file = compilerDiagnosticFile(line.trimStart());
    return file !== undefined && resolve(root, file) === expected;
  });
}

export class Checks {
  readonly config: Config;
  readonly state: string;
  readonly clean: Clean;
  readonly owner: number;
  constructor(config: Config, clean: Clean, owner = process.pid) {
    this.config = config;
    this.clean = clean;
    this.owner = owner;
    this.state = join(config.home, '.alibi');
  }
  private env(root: string): NodeJS.ProcessEnv {
    checkEnvFiles(root);
    checkEnvFiles(this.config.target);
    const database = this.config.database;
    return { ...childEnv(), DATABASE_URL: database, DIRECT_URL: database, RUN_DB_TESTS: '1' };
  }
  async tests(root: string, witness?: string, lcov?: string) {
    radarScripts.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    const args = ['--test', '--test-concurrency=1', '--test-reporter=tap', '--test-reporter-destination=stdout'];
    if (lcov) {
      rmSync(lcov, { force: true });
      args.push('--experimental-test-coverage', '--test-reporter=lcov', `--test-reporter-destination=${lcov}`);
    }
    args.push(witness ?? 'tests/*.test.ts');
    const result = await testCommand(join(root, 'node_modules', '.bin', 'tsx'), args, root, this.env(root), this.state, 120_000, this.owner);
    if (result.unavailable) return { name: 'test process', ok: false, detail: result.unavailable, caught: false, unavailable: true };
    if (result.code === 0 && lcov) {
      let output = '';
      try { output = readFileSync(lcov, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!/^SF:.+/m.test(output)) return { name: 'coverage tests', ok: false, detail: 'Tests did not produce LCOV source records', caught: false };
    }
    const failed = result.code !== 0;
    const detail = failed ? evidence(testFailure(result), this.clean, root) : 'Tests passed';
    let name = witness ? 'witness tests' : 'full tests';
    if (lcov) name = 'coverage tests';
    return { name, ok: !failed, detail, caught: failed };
  }
  typecheck(root: string, witness?: string): Check {
    radarScripts.parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')));
    const result = command('npm', ['run', 'typecheck'], root, this.env(root));
    const ok = result.code === 0;
    const failure = compilerFailure(result);
    return { name: 'typecheck', ok, detail: ok ? 'Typecheck passed' : evidence(failure, this.clean, root),
      ...(!ok && witness && hasCompilerDiagnostic(failure, root, witness) ? { witnessDiagnostic: true } : {}) };
  }
}
