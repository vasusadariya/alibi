import { join } from 'node:path';
import { Ledger } from '../src/ledger.ts';
import { NightControl } from '../src/night-control.ts';
import { NightLoop } from '../src/night-loop.ts';
import { finding, makeJobs } from './night-fake.ts';

const [date] = process.argv.slice(2);
const root = process.cwd();
const ledger = new Ledger(join(root, 'ledger.sqlite'));
const run = ledger.run(date)!;
const clock = { now: () => run.start, sleep: async () => {} };
const control = new NightControl(ledger, run, clock, () => {}, () => false);
const jobs = makeJobs(root, [finding('a')]);
await new NightLoop(control, {
  snapshot: async () => ({ sha: 'a'.repeat(40), jobs, issues: 1 }),
  execute: async () => { throw new Error('Expected to be killed during planning'); },
  async ask() { process.kill(process.pid, 'SIGKILL'); return ''; },
}).work();
