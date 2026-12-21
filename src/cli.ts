import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, redactEnv } from './config.ts';
import type { Config } from './config.ts';
import { deleteJobBranch } from './git.ts';
import { GitHub } from './github.ts';
import { omegaCrew, explainRejection } from './crew.ts';
import type { Job } from './jobs.ts';
import { Ledger } from './ledger.ts';
import type { Item } from './ledger.ts';
import { checkTestLock, claimLock } from './lock.ts';
import { createLog, message, safeRunId } from './log.ts';
import type { Clean, Emit } from './log.ts';
import { terminal } from './model.ts';
import { localDate } from './night.ts';
import { nightOptions, realClock } from './night-control.ts';
import type { NightOptions } from './night-control.ts';
import { finishWithReporter, finishOffline, preview } from './report.ts';
import { preflight } from './preflight.ts';
import { requireTirion } from './tirion.ts';
import { macPower, requireAC } from './power.ts';
import { runtime } from './runtime.ts';
import { launchWorker, nextRunId, supervise } from './supervisor.ts';
import { drillCommand } from './drill-cli.ts';
import { checkTirionLock } from './tirion-guard.ts';

function list(jobs: Job[], clean: Clean): void {
  console.table(jobs.map(({ id, findings, info }) => ({ job: id, issues: clean(findings.map(issue => issue.key).join(', ')),
    rule: clean(findings[0].rule), file: clean(findings[0].file), function: clean(info.name),
    mutants: info.mutants.length, v1: clean(info.reason ?? 'yes') })));
}

function select(key: string, ledger: Ledger, date: string, sha: string, jobs: Job[], emit: Emit): Item | undefined {
  const job = jobs.find(row => row.findings.some(issue => issue.key === key));
  if (!job) throw new Error('Issue key is not open on this night branch; run npm run issues');
  if (ledger.legacyItems(date).some(item => job.findings.some(issue => item.issueKey === issue.key))) {
    emit('already recorded', { item: job.id, detail: 'Historical Slice 1 job; not replayed' });
    return;
  }
  const existing = ledger.item(job.id, date);
  if (existing) return terminal(existing.status) ? undefined : existing;
  const item: Item = { id: job.id, date, issueKey: key, issueKeys: job.findings.map(issue => issue.key),
    status: job.plan ? 'queued' : 'skipped', step: job.plan ? 'prepare' : 'close', reworks: 0, base: sha, plan: job.plan,
    reason: job.info.reason };
  ledger.save(item);
  const event = job.plan ? 'handoff' : 'skipped';
  const data = { item: job.id, plan: job.plan, detail: job.info.reason };
  ledger.event(job.id, event, data);
  emit(event, data);
  return job.plan ? item : undefined;
}

async function main(argv: string[], clean: Clean): Promise<void> {
  const [name, argument, extra] = argv;
  const home = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  if (name === 'drill') {
    try { await drillCommand(home, fileURLToPath(import.meta.url), argv.slice(1), clean); }
    catch (error) { console.error('To resume an unfinished night: npm run night'); throw error; }
    return;
  }
  if (name === 'report') {
    if (!argument || extra) throw new Error('Usage: npm run report -- <runId>');
    safeRunId(argument);
    const ledger = new Ledger(join(home, '.alibi', 'ledger.sqlite'), clean, true);
    try { process.stdout.write(preview(home, argument, ledger)); }
    finally { ledger.close(); }
    return;
  }
  const options = name === 'night' ? nightOptions(argv.slice(1)) : undefined;
  if (!options && (extra || (name === 'issues' ? argument !== undefined && argument !== '--new' : !['item', 'finish'].includes(name ?? '') || !argument))) {
    throw new Error('Usage: npm run night [-- --hours N --max-items N] | npm run issues [-- --new] | npm run item -- <issueKey> | npm run finish -- <runId>');
  }
  const config = readConfig(home);
  if (options && process.platform === 'darwin') {
    requireAC(macPower());
    console.error('Keep your Mac plugged in and the lid open during the run.');
  }
  if (options) await preflight(config);
  const folder = join(home, '.alibi');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const ledgerPath = join(folder, 'ledger.sqlite');
  const release = claimLock(ledgerPath, join(folder, 'run.lock'));
  try {
    const unlockCrew = options ? undefined : claimLock(ledgerPath, join(folder, 'crew.lock'));
    try {
      if (!options) {
        checkTirionLock(folder);
        checkTestLock(join(folder, 'test.lock'));
      }
      const ledger = new Ledger(ledgerPath, clean);
      try {
        ledger.bind(config.target, config.project, config.database);
        if (options) {
          const expected = process.env.ALIBI_DRILL_RUN;
          if (expected) {
            const saved = ledger.unfinished();
            const resuming = process.env.ALIBI_DRILL_RESUME === '1';
            if (process.env.ALIBI_DRILL_OWNER !== String(process.ppid) || (resuming ? saved?.date !== expected
              : Boolean(saved) || nextRunId(ledger, localDate()) !== expected)) throw new Error('Drill night ownership changed; start refused');
          }
          // A resumed night keeps its own outage waits instead of refusing to start.
          if (!ledger.unfinished()) await requireTirion(home);
          await overnight(config, ledger, folder, options, Boolean(expected));
        }
        else if (name === 'finish') {
          safeRunId(argument!);
          const github = new GitHub(config.target);
          console.log(finishOffline(home, ledger, argument!, (branch, review) => github.nightDraft(branch, review, false), Date.now()));
        } else await execute(name, argument, config, ledger, folder);
      } finally { ledger.close(); }
    } finally { unlockCrew?.(); }
  } finally { release(); }
}

async function execute(name: string, argument: string | undefined, config: Config, ledger: Ledger, folder: string): Promise<void> {
  const saved = ledger.unfinished();
  if (saved && name === 'item') throw new Error('Resume the unfinished overnight run with npm run night');
  const date = name === 'issues' && argument === '--new' ? localDate() : saved?.date ?? localDate();
  const emit = createLog(config.home, date, ledger.clean);
  ledger.eventDate = date;
  const known = name === 'item' ? ledger.byIssue(argument!, date) : undefined;
  const legacy = name === 'item' && ledger.legacyNight()?.date === date ? ledger.byIssue(argument!) : undefined;
  if (legacy || (known && terminal(known.status))) {
    emit('already recorded', { item: (legacy ?? known)?.id, detail: 'Historical or terminal job; not replayed' });
    return;
  }
  const ports = runtime(config, ledger, folder, date, emit);
  try {
    if (name === 'issues') { list((await ports.snapshot('list')).jobs, ledger.clean); return; }
    let item = known;
    if (!item) {
      const { sha, jobs } = await ports.snapshot('item');
      item = select(argument!, ledger, date, sha, jobs, emit);
    }
    if (!item) return;
    await manualItem(ports, item, ledger, folder, emit, date);
  } catch (error) {
    emit('run-error', { detail: message(error) });
    throw error;
  }
}

async function manualItem(ports: ReturnType<typeof runtime>, item: Item, ledger: Ledger, folder: string, emit: Emit, date: string) {
  if (item.step !== 'prepare') emit('resume', { item: item.id, step: item.step, reworks: item.reworks });
  const ask = omegaCrew(join(folder, 'omega.sqlite'), process.env.ALIBI_MODEL);
  await ports.execute(item, { explain: (verdict, file) => explainRejection(verdict, ask, `${date}:${item.id}:${verdict.stage}:${item.reworks}`,
    ledger.clean, (event, data) => { ledger.event(item.id, event, data); emit(event, { item: item.id, ...data }); }, file) });
}

async function overnight(config: Config, ledger: Ledger, folder: string, options: NightOptions, drill: boolean): Promise<void> {
  const github = new GitHub(config.target);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stopping = () => controller.signal.aborted;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const awake = process.platform === 'darwin' ? spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' }) : undefined;
  awake?.on('error', () => console.error('Could not start caffeinate; keep this machine awake during the run'));
  const file = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './night-worker.ts' : './night-worker.js', import.meta.url));
  const emit = (date: string) => createLog(config.home, date, ledger.clean);
  try {
    await waitForCrew(folder, stopping);
    await supervise(ledger, localDate(), options, {
      clock: realClock, emit, stop: stopping, stopAfterFinishingSaved: drill,
      work: run => {
        if (!run.mainBefore && !run.resumes && !run.crashes) {
          try { run.mainBefore = github.main(); ledger.saveRun(run); }
          catch { /* Main confirmation is optional and must not stop the night. */ }
        }
        return launchWorker(file, run, controller.signal);
      },
      finish: run => finishWithReporter(config.home, ledger, run, {
        draft: (branch, review) => github.nightDraft(branch, review, false), readPR: number => github.view(number),
        publish: (branch, review) => github.publishNight(branch, review), main: () => github.main(),
        deleteBranch: (branch, sha) => deleteJobBranch(config.target, branch, sha),
      }, emit(run.date), Date.now(), omegaCrew(join(folder, 'omega.sqlite'), process.env.ALIBI_MODEL)),
    });
  } finally { awake?.kill(); process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

async function waitForCrew(folder: string, stopping: () => boolean): Promise<void> {
  // A surviving worker notices that it lost the run lock at its next safe boundary.
  while (!stopping()) {
    try {
      const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'crew.lock'));
      release();
      return;
    } catch (error) {
      if (!message(error).startsWith('Alibi is already running')) throw error;
      await realClock.sleep(1000);
    }
  }
}

try { await main(process.argv.slice(2), redactEnv); }
catch (error) {
  console.error(redactEnv(message(error)));
  process.exitCode = 1;
}
