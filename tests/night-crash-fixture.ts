import { join } from 'node:path';
import { Ledger } from '../src/ledger.ts';
import { NightControl } from '../src/night-control.ts';
import { NightLoop } from '../src/night-loop.ts';
import { answer, finding, makeJobs } from './night-fake.ts';

const [date, crashAt] = process.argv.slice(2);
const root = process.cwd();
const ledger = new Ledger(join(root, 'ledger.sqlite'));
const run = ledger.run(date)!;
const clock = { now: () => run.start, sleep: async () => {} };
const control = new NightControl(ledger, run, clock, () => {}, () => false);
const jobs = makeJobs(root, [finding('a')]);
await new NightLoop(control, {
  snapshot: async () => ({ sha: 'a'.repeat(40), jobs, issues: 1 }),
  async execute(item) {
    if (crashAt !== 'second-pass' || !item.retryOf) throw new Error('Expected second pass');
    ledger.save(item, { status: 'gated', step: 'merge', fixSha: 'a'.repeat(40), gatedSha: 'a'.repeat(40),
      analysisId: 'second-pass-analysis', pr: 2, mergeStarted: true });
    process.kill(process.pid, 'SIGKILL');
  },
  async ask() {
    if (crashAt === 'second-pass') return JSON.stringify(jobs.map(job => answer(job.id)));
    process.kill(process.pid, 'SIGKILL');
    return '';
  },
}).work();
