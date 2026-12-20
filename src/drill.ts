import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Ledger, Item, Run } from './ledger.ts';
import type { PR } from './model.ts';
import { itemBranch, nightBranch, terminal } from './model.ts';
import { message } from './log.ts';

export const points = ['Tirion edit', 'SonarQube gate', 'Merge intent'] as const;
export type Point = typeof points[number];
type Event = ReturnType<Ledger['history']>[number];
type Check = { name: string; ok: boolean; detail: string };
type Kill = { point: Point; event?: Event; at?: number; running?: string; gone?: boolean; merge?: string; recovery?: number };
export type Killed = { at: number; running: string; gone: boolean; drainError?: string };
export type DrillSession = {
  pid?: number;
  alive(): boolean;
  kill(point?: Point, workerPid?: number): Promise<Killed | undefined>;
};
export type DrillPorts = {
  run(): Run | undefined;
  history(after?: number): Event[];
  items(): Item[];
  launch(point?: Point, resume?: boolean): DrillSession;
  main(): string;
  view(number: number): PR;
  jobPRs(branch: string): PR[];
  mergeCommit(number: number): string;
  nightCommits(base: string, branch: string): { sha: string; parents: { sha: string }[] }[];
  stop(): boolean;
  sleep?(ms: number): Promise<unknown>;
  restartMs?: number;
};

function select(point: Point, events: Event[]): { marker: Event; finished: boolean } | undefined {
  for (const [i, event] of events.entries()) {
    const expected = point === 'Tirion edit' ? 'Tirion edit' : 'scan exact PR commit';
    if (point === 'Merge intent') {
      if (event.name === 'merge intent' && event.item && Number.isSafeInteger(event.data.pr)) return { marker: event,
        finished: events.slice(i + 1).some(later => later.item === event.item && later.name === 'step-end' && later.data.step === 'merge') };
      continue;
    }
    if (event.name !== 'intent' || event.data.name !== expected || !event.item) continue;
    if (point === 'SonarQube gate' && event.data.step !== 'gate') continue;
    if (point === 'Tirion edit' && event.data.step !== 'pin' && event.data.step !== 'fix') continue;
    return { marker: event, finished: events.slice(i + 1)
      .some(later => later.item === event.item && later.data.name === expected && later.name === 'effect result') };
  }
}

const stepKey = (event: Event) => `${event.item ?? ''}/${String(event.data.step)}/${String(event.data.attempt ?? 0)}`;
export function auditSteps(events: Event[], kills: Kill[]): Check[] {
  const completed = new Set<string>();
  const repeated: string[] = [];
  for (const event of events) {
    if (!event.item) continue;
    const key = stepKey(event);
    if (event.name === 'step-start' && completed.has(key)) repeated.push(key);
    if (event.name === 'step-end') completed.add(key);
  }
  const interrupted = kills.flatMap(kill => {
    if (!kill.event || kill.at === undefined) return [];
    const cut = kill.event;
    const start = events.findLast(event => event.id <= cut.id && event.name === 'step-start' && event.item === cut.item);
    if (!start) return [`${kill.point}: no recorded step start`];
    const key = stepKey(start);
    const resumed = events.find(event => event.id > cut.id && event.name === 'resume');
    const replay = resumed && events.some(event => event.id > resumed.id && event.name === 'step-start' && stepKey(event) === key);
    return [`${kill.point}: ${key} ${replay ? 'replayed after recovery' : 'not replayed'}`];
  });
  return [ { name: 'No completed step repeated', ok: !repeated.length,
    detail: repeated.length ? repeated.join(', ') : `${completed.size} saved completions, none repeated` },
  { name: 'Interrupted steps identified', ok: interrupted.length === points.length && !interrupted.some(line => line.includes('no recorded')),
    detail: interrupted.join('; ') || 'No interruptions recorded' } ];
}

function audit(name: string, check: () => string): Check {
  try { return { name, ok: true, detail: check() }; }
  catch (error) { return { name, ok: false, detail: message(error) }; }
}

function audits(date: string, base: string, ports: DrillPorts, kills: Kill[]): Check[] {
  const run = ports.run();
  const items = ports.items();
  const started = items.filter(item => item.base && item.plan);
  const merged = items.filter(item => item.status === 'merged');
  const night = nightBranch(date);
  return [
    ...kills.map(kill => ({ name: kill.point, ok: kill.gone === true && kill.recovery !== undefined &&
      (kill.point !== 'Merge intent' || kill.merge === 'merged' || kill.merge === 'not merged'),
      detail: kill.at === undefined ? 'not reached' : kill.recovery === undefined ? 'recovery not confirmed' : 'interrupted and recovered' })),
    ...auditSteps(ports.history(), kills),
    audit('Every started job finished', () => {
      if (!run?.finalized || run.active || !started.length || items.some(item => !terminal(item.status)) ||
          started.some(item => item.disposition === 'carried over')) throw new Error('Run or a started job did not finish');
      return `${started.length} started jobs finished; unclaimed queue entries are not drill jobs`;
    }),
    audit('At most one PR per job branch', () => {
      for (const item of started) {
        const branch = itemBranch(item.plan!, date);
        const prs = ports.jobPRs(branch);
        if (prs.length > 1 || (item.pr && !prs.some(pr => pr.number === item.pr))) throw new Error(`PR mismatch on ${branch}`);
      }
      return `${started.length} job branches checked`;
    }),
    audit('Exactly one squash commit per merged PR', () => {
      if (!merged.length) throw new Error('No merged PR to verify');
      const commits = ports.nightCommits(base, night);
      const expected = new Set(merged.map(item => {
        if (!item.pr || !item.plan) throw new Error(`Missing PR or plan for ${item.id}`);
        const pr = ports.view(item.pr);
        if (pr.state !== 'MERGED' || pr.isCrossRepository || pr.headRefOid !== item.gatedSha ||
            pr.headRefName !== itemBranch(item.plan, date) || pr.baseRefName !== night) throw new Error(`PR ${item.pr} differs from the ledger`);
        const squash = ports.mergeCommit(item.pr);
        if (squash === pr.headRefOid) throw new Error(`PR ${item.pr} retained its original head instead of a squash commit`);
        return squash;
      }));
      if (expected.size !== merged.length || commits.length !== expected.size || commits.some((commit, index) =>
        !expected.has(commit.sha) || commit.parents.length !== 1 || commit.parents[0].sha !== (commits[index - 1]?.sha ?? base))) {
        throw new Error('Night history is not a linear sequence of distinct PR squash commits');
      }
      return `${expected.size} distinct squash commits on the night branch`;
    }),
    audit('Main unchanged', () => {
      if (ports.main() !== base) throw new Error('Main differs from its pre-drill SHA');
      return base;
    }),
  ];
}

export async function runDrill(date: string, base: string, ports: DrillPorts): Promise<{ kills: Kill[]; checks: Check[] }> {
  const sleep = ports.sleep ?? delay;
  const kills: Kill[] = points.map(point => ({ point }));
  let session: DrillSession | undefined;
  let cursor = 0;
  let failure: Check | undefined;
  const stopped = () => { if (ports.stop()) throw new Error('Drill interrupted; resume with npm run night'); };
  try {
    session = ports.launch(points[0]);
    for (const [index, kill] of kills.entries()) {
      while (session.alive()) {
        stopped();
        const candidate = select(kill.point, ports.history(cursor));
        if (candidate) {
          const { marker, finished } = candidate;
          if (finished) throw new Error(`Missed the first ${kill.point} checkpoint; no later job will be substituted`);
          const pid = Number(marker.data.pid);
          if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Checkpoint lacks a verified worker PID');
          const result = await session.kill(kill.point, pid);
          if (result) {
            Object.assign(kill, result, { event: marker });
            if (!result.gone) throw new Error(result.drainError ?? 'Process exit not confirmed');
            if (kill.point === 'Merge intent') {
              try { kill.merge = ports.view(Number(marker.data.pr)).state === 'MERGED' ? 'merged' : 'not merged'; }
              catch (error) { kill.merge = `unknown: ${message(error)}`; }
            }
            await sleep(ports.restartMs ?? 3_000);
            stopped();
            const last = ports.history().at(-1)?.id ?? marker.id;
            session = ports.launch(points[index + 1], true);
            while (true) {
              stopped();
              const resume = ports.history(last).find(event => event.name === 'resume');
              if (resume) { kill.recovery = Math.max(0, Date.parse(resume.ts) - result.at); cursor = resume.id; break; }
              if (!session.alive()) break;
              await sleep(25);
            }
            if (kill.recovery === undefined) throw new Error(`No ledger resume after ${kill.point}`);
            break;
          }
        }
        await sleep(25);
      }
      if (kill.at === undefined) break;
    }
    while (session.alive()) { stopped(); await sleep(100); }
  } catch (error) {
    failure = { name: 'Drill execution', ok: false, detail: message(error) };
    if (session?.alive()) {
      try { await session.kill(); } catch (cleanup) {
        const pid = session.pid ? ` (supervisor PID ${session.pid})` : '';
        failure.detail += `; safe shutdown not confirmed: ${message(cleanup)}. The night may still be running${pid}. Stop it with: touch .alibi/STOP`;
      }
    }
  }
  let checks: Check[];
  try { checks = audits(date, base, ports, kills); }
  catch (error) { checks = [{ name: 'Audit evidence available', ok: false, detail: message(error) }]; }
  return { kills, checks: [...(failure ? [failure] : []), ...checks] };
}

export function writeDrill(home: string, date: string, result: Awaited<ReturnType<typeof runDrill>>, clean: (value: string) => string): string {
  nightBranch(date);
  const folder = join(home, 'runs', 'drill');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${date}.md`);
  const temp = `${path}.${process.pid}.tmp`;
  const text = [`# Recovery drill — ${date}`, '', '## Interruptions', ...result.kills.map(kill =>
    kill.at === undefined ? `- ${kill.point}: not reached` :
      `- ${kill.point}: ${new Date(kill.at).toISOString()} — ${kill.running}; job ${kill.event?.item ?? 'unknown'}; ` +
      `recovery ${kill.recovery === undefined ? 'not confirmed' : `${kill.recovery} ms`}${kill.merge ? `; GitHub before restart: ${kill.merge}` : ''}`),
  '', '## Audit', ...result.checks.map(check => `- **${check.ok ? 'PASS' : 'FAIL'}:** ${check.name} — ${check.detail.replace(/[\r\n]+/g, ' ')}`), ''].join('\n');
  writeFileSync(temp, clean(text), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
  return path;
}