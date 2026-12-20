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

export function hasCompilerDiagnostic(text: string, root: string, witness: string): boolean {
  const expected = resolve(root, witness);
  return stripVTControlCharacters(text).split(/\r?\n/).some(line => {
    const file = /^\s*(.+?)(?:\(\d+,\d+\):|:\d+:\d+\s+-)\s+error TS\d+:/.exec(line)?.[1];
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
