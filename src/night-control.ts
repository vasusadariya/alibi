import { setTimeout as delay } from 'node:timers/promises';
import { nightLimits } from './config.ts';
import { evidence } from './evidence.ts';
import type { Ledger, Phase, Run } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import type { Power } from './power.ts';
import type { Health } from './service.ts';
import { Halt, healthy, JobStopped, NightStop, outageMinutes } from './service.ts';

export type Clock = { now(): number; sleep(ms: number): Promise<unknown> };
export const realClock: Clock = { now: Date.now, sleep: delay };
export type NightOptions = { hours: number; maxItems: number; every?: number };

export function nightOptions(args: string[]): NightOptions {
  const result: NightOptions = { hours: nightLimits.hours, maxItems: nightLimits.jobs };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = Number(args[i + 1]);
    if (seen.has(flag) || !Number.isFinite(value) || value <= 0) throw new Error(`Invalid night option: ${flag}`);
    seen.add(flag);
    if (flag === '--hours' && value * 3_600_000 >= 1 && value * 3_600_000 + nightLimits.graceMs < 2 ** 31) result.hours = value;
    else if (flag === '--max-items' && Number.isSafeInteger(value)) result.maxItems = value;
    else if (flag === '--every' && value <= 120) result.every = value;
    else throw new Error(`Invalid night option: ${flag}`);
  }
  return result;
}

export function newRun(date: string, now: number, options: NightOptions): Run {
  return { date, start: now, deadline: now + options.hours * 3_600_000, maxItems: options.maxItems,
    ...(options.every ? { paceMs: Math.round(options.every * 60_000) } : {}),
    queue: [], revision: 0, jobs: 0, edits: 0, crashes: 0, resumes: 0, retries: 0,
    phase: 'paused', since: now, time: { working: 0, idle: 0, outage: 0, paused: 0 } };
}

export function switchPhase(run: Run, phase: Phase, now: number): void {
  run.time[run.phase] += Math.max(0, now - run.since);
  run.phase = phase;
  run.since = now;
}

export function brake(run: Run, now: number, stop: boolean): void {
  if (stop) throw new NightStop('.alibi/STOP is present');
  if (run.active) {
    if (now >= run.deadline + nightLimits.graceMs) throw new NightStop('Active job grace period ended');
    return;
  }
  if (now >= run.deadline) throw new NightStop('Night window ended');
  if (run.jobs >= run.maxItems) throw new NightStop('Job limit reached');
  if (run.edits >= nightLimits.edits) throw new NightStop('Tirion launch limit reached');
}

export class NightControl {
  readonly ledger: Ledger;
  readonly state: Run;
  readonly clock: Clock;
  readonly emit: Emit;
  readonly stop: () => boolean;
  constructor(ledger: Ledger, state: Run, clock: Clock, emit: Emit, stop: () => boolean) {
    this.ledger = ledger; this.state = state; this.clock = clock; this.emit = emit; this.stop = stop;
  }
  save(): void {
    this.state.heartbeat = this.clock.now();
    this.ledger.saveRun(this.state);
  }
  dropped(cause: string, key: string): void {
    const last = this.state.failures;
    if (last?.last === key) return;
    this.state.failures = { cause, count: last?.cause === cause ? last.count + 1 : 1, last: key };
    this.save();
    this.record('job failure', { cause, count: this.state.failures.count });
  }
  record(event: string, data: Record<string, unknown> = {}): void {
    this.save();
    this.ledger.event(this.state.active ?? null, event, data);
    this.emit(event, { item: this.state.active, ...data });
  }
  phase(phase: Phase): void {
    switchPhase(this.state, phase, this.clock.now());
    this.save();
  }
  boundary = (): void => { brake(this.state, this.clock.now(), this.stop()); };
  launch = (): void => {
    this.boundary();
    if (this.state.edits >= nightLimits.edits) throw new NightStop('Tirion launch limit reached');
    this.state.edits++;
    this.save();
  };
  editSeconds = (): number => Math.max(1, Math.min(nightLimits.editSeconds,
    Math.floor((this.state.deadline + nightLimits.graceMs - this.clock.now()) / 1000)));

  checkPower(power: Power | undefined): void {
    if (!power) return;
    const previous = this.state.power;
    this.state.power = power.source;
    if (power.source === 'ac' && !previous) this.state.batteryMs ??= 0;
    if (power.source === 'battery' && previous !== 'battery') {
      this.state.batterySince = this.clock.now();
      this.record('battery warning', { charge: power.charge, at: new Date(this.clock.now()).toISOString(),
        detail: `Mac switched to battery (${power.charge === undefined ? 'charge unknown' : `${power.charge}%`})` });
    } else if (previous !== power.source) {
      if (this.state.batterySince !== undefined) {
        this.state.batteryMs = (this.state.batteryMs ?? 0) + Math.max(0, this.clock.now() - this.state.batterySince);
        this.state.batterySince = undefined;
      }
      this.save();
    }
  }

  settleWait(): boolean {
    const due = this.state.waitingUntil;
    if (due === undefined) return false;
    this.state.waitingUntil = undefined;
    const end = this.clock.now();
    if (end - due <= 120_000) { this.save(); return false; }
    switchPhase(this.state, this.state.phase, due);
    this.state.since = end;
    this.state.suspended = (this.state.suspended ?? 0) + end - due;
    this.record('machine asleep or suspended', { start: new Date(due).toISOString(), end: new Date(end).toISOString(), ms: end - due });
    return true;
  }

  wait = async (ms: number): Promise<boolean> => {
    this.state.waitingUntil = this.clock.now() + ms;
    this.save();
    await this.clock.sleep(ms);
    return this.settleWait();
  };

  private async sleepUntil(until: number): Promise<void> {
    while (this.clock.now() < until) {
      this.boundary();
      if (await this.wait(Math.min(15_000, until - this.clock.now()))) return;
    }
  }
  jobStarted(id: string): void {
    this.state.active = id;
    this.state.jobs++;
    this.state.lastJobAt = this.clock.now();
  }
  /** Wait until the next job may start. Returns true if it waited, so the caller looks at the repository again. */
  async pace(): Promise<boolean> {
    const { paceMs, lastJobAt } = this.state;
    if (!paceMs || lastJobAt === undefined || this.clock.now() >= lastJobAt + paceMs) return false;
    await this.idle(lastJobAt + paceMs, `Spacing jobs at least ${paceMs / 60_000} minutes apart`);
    return true;
  }
  async idle(until = this.clock.now() + nightLimits.idleMs, detail = 'No eligible jobs; waiting for the next rescan'): Promise<void> {
    if (this.state.idleUntil === undefined) {
      this.state.idleUntil = Math.min(this.state.deadline, until);
      this.phase('idle');
      this.record('idle', { detail, until: this.state.idleUntil });
    }
    await this.sleepUntil(this.state.idleUntil);
    this.state.idleUntil = undefined;
    this.phase('working');
    this.boundary();
  }
  private async waitOutage(wait: NonNullable<Run['outage']>): Promise<void> {
    await this.sleepUntil(wait.until);
    if (this.clock.now() >= this.state.deadline) throw new NightStop(`Night window ended during outage: ${wait.detail}`);
    this.boundary();
    this.phase('working');
  }
  private scheduleOutage(name: string, error: unknown, attempt: number): NonNullable<Run['outage']> {
    const detail = evidence(`${name}: ${message(error)}`, this.ledger.clean);
    const minutes = outageMinutes(attempt);
    const until = Math.min(this.state.deadline, this.clock.now() + minutes * 60_000);
    this.state.outage = { name, attempt, until, detail };
    this.state.retries++;
    this.phase('outage');
    this.record('outage wait', { detail, minutes, until });
    return this.state.outage;
  }
  private recoverOutage(name: string): void {
    if (this.state.outage?.name !== name) return;
    this.state.outage = undefined;
    this.record('outage recovered', { detail: name });
  }
  retry = async <T>(name: string, action: () => T | Promise<T>, health?: Health): Promise<T> => {
    let saved = this.state.outage;
    // Resume the not-yet-serviced wait before replaying a step that contains several effects.
    if (saved && this.state.phase === 'outage') await this.waitOutage(saved);
    for (;;) {
      this.boundary();
      try {
        const result = await action();
        this.recoverOutage(name);
        return result;
      } catch (error) {
        if (error instanceof Halt || error instanceof NightStop || error instanceof JobStopped) throw error;
        const attempt = saved?.name === name ? saved.attempt + 1 : 0;
        if (attempt >= 3 && health && this.state.active && await healthy(health)) {
          this.state.outage = undefined;
          this.save();
          throw new JobStopped(evidence(`${name}: ${message(error)}`, this.ledger.clean), 'blocked');
        }
        saved = this.scheduleOutage(name, error, attempt);
        await this.waitOutage(saved);
      }
    }
  };
}
