import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { groupJobs } from '../src/jobs.ts';
import { Ledger } from '../src/ledger.ts';
import type { Run } from '../src/ledger.ts';
import type { Issue } from '../src/model.ts';
import { NightControl, newRun } from '../src/night-control.ts';
import { NightLoop } from '../src/night-loop.ts';
import type { LoopPorts } from '../src/night-loop.ts';

export const day = '2026-12-20';
export const source = 'const score = xs.map(x => {\n  if (x > 0 && x < 5) return 1;\n  return x === 0 ? 2 : 3;\n});\n';
export const finding = (key: string, rule = 'typescript:S1', line = 2): Issue => ({ key, rule, line, file: 'example.ts', message: `Finding ${key}` });
export const makeJobs = (root: string, issues: Issue[], text = source) => {
  writeFileSync(join(root, 'example.ts'), text);
  return groupJobs(root, issues);
};
export const answer = (id: string) => ({ itemId: id, risk: 'low', value: 'medium', preserve: 'Return 2 when x is zero' });

export function fakeNight(t: TestContext, date = day) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-night-')));
  const path = join(root, 'ledger.sqlite');
  const ledger = new Ledger(path);
  t.after(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  let now = Date.parse(`${date}T21:00:00Z`);
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; } };
  const run = ledger.saveRun(newRun(date, now, { hours: 6.5, maxItems: 30 }));
  const logs: { event: string; detail?: unknown }[] = [];
  const emit = (event: string, data: Record<string, unknown> = {}) => { logs.push({ event, ...data }); };
  ledger.eventDate = date;
  const control = (state: Run, stop = () => false) => new NightControl(ledger, state, clock, emit, stop);
  const loop = (ports: Partial<LoopPorts> = {}, state = run, stop?: () => boolean) => new NightLoop(control(state, stop), {
    async snapshot() { return { jobs: [], sha: 'a'.repeat(40), issues: 0 }; },
    async execute(item) { ledger.save(item, { status: 'merged', branchRefreshed: true }); },
    async ask(_role, _thread, input) {
      const jobs = JSON.parse(input) as { itemId: string }[];
      return JSON.stringify(jobs.map(job => answer(job.itemId)));
    },
    ...ports,
  });
  return { root, path, ledger, clock, run, control, loop, logs, emit, advance: (ms: number) => { now += ms; } };
}
