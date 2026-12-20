import { spawn } from 'node:child_process';
import { nightLimits } from './config.ts';
import type { Ledger, Run } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { NightControl, newRun, switchPhase } from './night-control.ts';
import type { Clock, NightOptions } from './night-control.ts';

export type WorkerExit = 'stopped' | 'deadline' | 'crashed';
type Ports = {
  clock: Clock; emit(date: string): Emit; stop(): boolean;
  work(run: Run): Promise<WorkerExit>;
  finish(run: Run): void | Promise<void>;
  stopAfterFinishingSaved?: boolean;
};

export async function supervise(ledger: Ledger, today: string, options: NightOptions, ports: Ports): Promise<void> {
  let run = ledger.unfinished();
  if (run && (run.end !== undefined || run.stop || (run.date.slice(0, 10) < today && ports.clock.now() >= run.deadline))) {
    pauseInterruptedWork(run, ports.clock.now());
    run.stop ??= 'Older night window expired';
    await ports.finish(run);
    if (ports.stopAfterFinishingSaved) return;
    run = undefined;
  }
  const existing = run;
  run ??= ledger.saveRun(newRun(nextRunId(ledger, today), ports.clock.now(), options));
  const emit = ports.emit(run.date);
  ledger.eventDate = run.date;
  if (existing) {
    // Older builds tracked rejected attempts with a job:stage:attempt key.
    if (run.failures?.last?.includes(':')) run.failures = undefined;
    pauseInterruptedWork(run, ports.clock.now());
    resume(ledger, run, emit);
  }
  else {
    ledger.event(null, 'night start', { deadline: run.deadline, maxItems: run.maxItems });
    emit('night start', { deadline: run.deadline, maxItems: run.maxItems });
  }
  await drive(ledger, run, ports, emit);
}

export function nextRunId(ledger: Ledger, today: string): string {
  if (!ledger.run(today) && ledger.legacyNight()?.date !== today) return today;
  for (let number = 2; ; number++) {
    const id = `${today}-${number}`;
    if (!ledger.run(id)) return id;
  }
}

function pauseInterruptedWork(run: Run, now: number): void {
  if (run.phase === 'working') switchPhase(run, 'paused', run.heartbeat ?? run.since);
  let until: number | undefined;
  if (run.phase === 'idle') until = run.idleUntil;
  if (run.phase === 'outage') until = run.outage?.until;
  if (until !== undefined && now > until) switchPhase(run, 'paused', until);
}

function resume(ledger: Ledger, run: Run, emit: Emit): void {
  run.resumes++;
  ledger.saveRun(run);
  const data = { item: run.active, detail: 'Resuming saved night state' };
  ledger.event(run.active ?? null, 'resume', data);
  emit('resume', data);
}

async function drive(ledger: Ledger, run: Run, ports: Ports, emit: Emit): Promise<void> {
  for (;;) {
    run.stop ??= stopReason(run, ports);
    if (run.stop) break;
    const exit = await runWorker(ledger, run, ports, emit);
    run = ledger.run(run.date)!;
    if (exit === 'deadline') {
      new NightControl(ledger, run, ports.clock, emit, ports.stop).settleWait();
      run.stop ??= 'Active job grace period ended; worker stopped for reconciliation';
    } else if (run.waitingUntil !== undefined) {
      run.waitingUntil = undefined;
      ledger.saveRun(run);
    }
    if (ports.stop()) run.stop ??= 'Supervisor stopped';
    if (run.stop || !await restart(ledger, run, ports, emit)) break;
  }
  ledger.saveRun(run);
  ledger.event(run.active ?? null, 'night end', { detail: run.stop });
  emit('night end', { detail: run.stop });
  await ports.finish(run);
}

function stopReason(run: Run, ports: Ports): string | undefined {
  if (ports.stop()) return 'Supervisor stopped';
  const limit = run.deadline + (run.active ? nightLimits.graceMs : 0);
  if (ports.clock.now() < limit) return;
  if (run.outage) return `Night window ended during outage: ${run.outage.detail}`;
  return run.active ? 'Active job grace period ended' : 'Night window ended';
}

async function runWorker(ledger: Ledger, run: Run, ports: Ports, emit: Emit): Promise<WorkerExit> {
  try { return await ports.work(run); }
  catch (error) {
    const detail = ledger.clean(message(error));
    ledger.event(run.active ?? null, 'worker error', { detail });
    emit('worker error', { detail });
    return 'crashed';
  }
}

async function restart(ledger: Ledger, run: Run, ports: Ports, emit: Emit): Promise<boolean> {
  run.crashes++;
  if (run.phase === 'working') switchPhase(run, 'paused', ports.clock.now());
  ledger.saveRun(run);
  const data = { item: run.active, crashes: run.crashes, detail: 'Worker crashed' };
  ledger.event(run.active ?? null, 'crash', data);
  emit('crash', data);
  if (run.crashes > nightLimits.crashes) {
    run.stop = 'Crash restart limit reached';
    return false;
  }
  const wait = Math.min(60_000, 1000 * 2 ** (run.crashes - 1));
  ledger.event(run.active ?? null, 'restart', { wait });
  emit('restart', { wait });
  const remaining = run.deadline + (run.active ? nightLimits.graceMs : 0) - ports.clock.now();
  if (remaining > 0) await new NightControl(ledger, run, ports.clock, emit, ports.stop).wait(Math.min(wait, remaining));
  resume(ledger, run, emit);
  return true;
}

export function launchWorker(file: string, run: Run, stop: AbortSignal): Promise<WorkerExit> {
  const flags = file.endsWith('.ts') ? ['--experimental-strip-types'] : [];
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...flags, file, run.date, String(process.pid)], { detached: true, stdio: 'ignore' });
    const signal = (name: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    };
    let deadline = false;
    const stopWorker = () => { child.kill('SIGTERM'); };
    const timer = setTimeout(() => {
      deadline = true;
      signal('SIGKILL');
    }, Math.max(1, run.deadline + nightLimits.graceMs - Date.now()));
    stop.addEventListener('abort', stopWorker, { once: true });
    const done = (result: WorkerExit) => {
      clearTimeout(timer);
      stop.removeEventListener('abort', stopWorker);
      resolve(result);
    };
    child.once('error', () => done('crashed'));
    child.once('exit', code => {
      if (deadline) done('deadline');
      else done(code === 0 ? 'stopped' : 'crashed');
    });
    if (stop.aborted) stopWorker();
  });
}
