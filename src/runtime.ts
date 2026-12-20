import { join } from 'node:path';
import { Checks } from './checks.ts';
import type { Config } from './config.ts';
import { Trees } from './git.ts';
import { GitHub } from './github.ts';
import { operations } from './item-operations.ts';
import { groupJobs } from './jobs.ts';
import type { Item, Ledger, Run } from './ledger.ts';
import type { Emit } from './log.ts';
import { Machine } from './machine.ts';
import type { MachineControls } from './machine.ts';
import { NightRun } from './night.ts';
import type { Retry } from './service.ts';
import { Sonar } from './sonar.ts';
import { runOne } from './workflow.ts';

export function runtime(config: Config, ledger: Ledger, folder: string, date: string, emit: Emit,
  opts: { run?: Run; owner?: number; retry?: Retry; seconds?: () => number; checkPower?: () => void } = {}) {
  const github = new GitHub(config.target);
  const trees = new Trees(config);
  const checks = new Checks(config, ledger.clean, opts.owner);
  const sonar = new Sonar(config);
  const night = new NightRun(date, { ledger, trees, checks, sonar, emit, lcov: join(folder, 'night.lcov'), retry: opts.retry, run: opts.run, checkPower: opts.checkPower, githubHealth: () => github.health() });
  const lcov = (id: string) => join(folder, `${date}-${id}.lcov`);
  const ops = operations({ trees, checks, sonar, github, project: config.project, night: night.branch, date,
    lcov, clean: ledger.clean, refresh: item => night.refresh(item), tirionTimeout: opts.seconds });
  return {
    night,
    async baseline() { await night.checkout('baseline'); },
    async snapshot(mode: 'list' | 'item' | 'current') {
      const { root, sha } = await night.checkout(mode);
      const issues = await night.issues();
      return { sha, jobs: groupJobs(root, issues), issues: issues.length };
    },
    execute(item: Item, controls?: MachineControls) {
      const afterMergeDispatch = process.env.ALIBI_DRILL_POINT === 'Merge intent'
        ? () => new Promise(resolve => setTimeout(resolve, 2_000)) : undefined;
      return runOne(join(folder, 'omega.sqlite'), new Machine(ledger, ops, item, night.branch, emit, undefined, { ...controls, afterMergeDispatch }));
    },
  };
}
