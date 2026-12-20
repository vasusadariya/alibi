import { explainRejection, orderJobs } from './crew.ts';
import type { Ask } from './crew.ts';
import { currentJob, issueKeys } from './jobs.ts';
import type { Job } from './jobs.ts';
import type { Item } from './ledger.ts';
import type { MachineControls } from './machine.ts';
import { terminal } from './model.ts';
import type { NightControl } from './night-control.ts';
import { nightLimits } from './config.ts';
import { Halt, JobStopped, NightStop } from './service.ts';

export type Snapshot = { sha: string; jobs: Job[]; issues: number };
export type LoopPorts = {
  snapshot(mode: 'item' | 'current' | 'list'): Promise<Snapshot>;
  execute(item: Item, controls: MachineControls): Promise<void>;
  ask: Ask;
  baseline?(): Promise<void>;
  checkPower?(): void;
};

export class NightLoop {
  readonly control: NightControl;
  readonly ports: LoopPorts;
  constructor(control: NightControl, ports: LoopPorts) { this.control = control; this.ports = ports; }
  private get run() { return this.control.state; }
  private get ledger() { return this.control.ledger; }

  async work(): Promise<string> {
    try {
      if (this.run.idleUntil !== undefined) await this.control.idle();
      else if (this.run.phase === 'paused') this.control.phase('working');
      for (;;) {
        // Bookkeeping of a terminal job is safe even if a stop arrived after its last step.
        if (this.run.active) await this.runActive();
        this.ports.checkPower?.();
        await this.recheckBaseline();
        this.control.boundary();
        const snapshot = await this.snapshot();
        await this.discover(snapshot.jobs);
        this.control.boundary();
        if (!this.run.queue.length) {
          const retry = this.nextRetry(snapshot);
          if (retry) {
            if (!await this.control.pace()) this.claimRetry(retry);
            continue;
          }
          this.run.rescan = true;
          await this.control.idle();
          continue;
        }
        if (await this.control.pace()) continue;
        const current = await this.ports.snapshot('current');
        this.control.boundary();
        this.claim(current);
      }
    } catch (error) {
      if (!(error instanceof NightStop || error instanceof Halt)) throw error;
      this.control.record('brake', { detail: error.message });
      return error.message;
    }
  }

  private async snapshot(): Promise<Snapshot> {
    let mode: 'item' | 'list' | 'current' = 'current';
    if (!this.run.baseline) mode = 'item';
    else if (this.run.rescan) mode = 'list';
    const result = await this.ports.snapshot(mode);
    this.run.before ??= result.issues;
    this.run.after = result.issues;
    this.run.rescan = false;
    this.control.save();
    return result;
  }

  private freshJobs(jobs: Job[]): Job[] {
    const seen = [...this.ledger.items(this.run.date), ...this.ledger.legacyItems(this.run.date)];
    const ids = new Set(seen.map(item => item.id));
    const keys = new Set(seen.flatMap(issueKeys));
    return jobs.filter(job => !ids.has(job.id) && !job.findings.some(issue => keys.has(issue.key)));
  }

  private async discover(jobs: Job[]): Promise<void> {
    const fresh = this.freshJobs(jobs);
    for (const job of fresh.filter(job => !job.plan)) this.skip(job.id, job.info.reason!, job.findings.map(issue => issue.key));
    if (!this.run.batch) {
      const eligible = fresh.filter(job => job.plan);
      if (!eligible.length && this.run.planned) return;
      this.run.batch = { id: ++this.run.revision, jobs: eligible.map(job => job.id) };
      this.control.save();
    }
    const { id, jobs: ids } = this.run.batch;
    const byId = new Map(jobs.map(job => [job.id, job]));
    const batch = ids.flatMap(key => {
      const job = byId.get(key);
      return job?.plan ? [job] : [];
    });
    const plan = batch.length ? await orderJobs(batch, this.ports.ask, `${this.run.date}:plan:${id}`, this.ledger.clean,
      (event, data) => this.control.record(event, data)) : [];
    if (!batch.length) this.control.record('handoff', { agent: 'planner', plan: [], detail: 'No eligible jobs to send to model' });
    for (const decision of plan) this.enqueue(byId.get(decision.itemId)!, decision);
    this.run.queue.push(...plan.map(decision => decision.itemId));
    const model = plan.filter(decision => decision.origin === 'model').length;
    this.run.plannerModel = (this.run.plannerModel ?? 0) + model;
    this.run.plannerFallback = (this.run.plannerFallback ?? 0) + plan.length - model;
    this.run.planned = true;
    this.run.batch = undefined;
    this.control.save();
  }

  private enqueue(job: Job, decision: Pick<NonNullable<Job['plan']>, 'risk' | 'preserve'>): void {
    this.ledger.save({ id: job.id, date: this.run.date, issueKey: job.findings[0].key, issueKeys: job.findings.map(issue => issue.key),
      status: 'queued', step: 'prepare', reworks: 0, plan: { ...job.plan!, risk: decision.risk, preserve: decision.preserve } });
  }

  private skip(id: string, reason: string, keys: string[], item?: Item): void {
    this.ledger.save(item ?? { id, date: this.run.date, issueKey: keys[0], issueKeys: keys,
      status: 'skipped', step: 'close', reworks: 0 }, { status: 'skipped', step: 'close', reason });
    this.control.record('skipped', { item: id, detail: reason, issues: keys });
  }

  private claim(snapshot: Snapshot): void {
    const id = this.run.queue[0];
    const item = this.ledger.item(id, this.run.date);
    if (!item?.plan) throw new Error('Saved queue has no job plan');
    this.run.queue.shift();
    if (terminal(item.status)) { this.control.save(); return; }
    const job = currentJob(snapshot.jobs, id, issueKeys(item));
    if (!job?.plan) {
      this.skip(id, job?.info.reason ?? 'resolved by another fix', issueKeys(item), item);
      this.control.save();
      return;
    }
    this.ledger.save(item, { base: snapshot.sha, issueKey: job.findings[0].key, issueKeys: job.findings.map(issue => issue.key),
      plan: { ...job.plan, itemId: id, risk: item.plan.risk, preserve: item.plan.preserve } });
    this.control.jobStarted(id);
    this.control.save();
    this.control.record('job refreshed', { sha: snapshot.sha, findings: job.findings, mutants: job.info.mutants.length });
  }

  private claimRetry(item: Item): void {
    this.ledger.save(item);
    this.control.jobStarted(item.id);
    this.control.record('second pass', { retryOf: item.retryOf, detail: item.priorReason, sha: item.base });
  }

  private nextRetry(snapshot: Snapshot): Item | undefined {
    const items = this.ledger.items(this.run.date);
    for (const first of items) {
      if (first.status !== 'dropped' || first.retryOf || first.disposition || !first.plan) continue;
      if (items.some(item => item.status === 'merged' && issueKeys(item).some(key => issueKeys(first).includes(key)))) continue;
      const id = `${first.id}-retry`;
      const saved = items.find(item => item.id === id);
      if (saved && (terminal(saved.status) || saved.step !== 'prepare')) continue;
      const job = currentJob(snapshot.jobs, first.id, issueKeys(first));
      if (!job?.plan) continue;
      return { id, retryOf: first.id, priorReason: first.reason ?? first.failureCause,
        date: this.run.date, issueKey: job.findings[0].key, issueKeys: job.findings.map(issue => issue.key),
        status: 'queued', step: 'prepare', reworks: 0, base: snapshot.sha,
        plan: { ...job.plan, itemId: first.plan.itemId, risk: first.plan.risk, preserve: first.plan.preserve, retry: true } };
    }
  }

  private async recheckBaseline(): Promise<void> {
    if ((this.run.failures?.count ?? 0) < nightLimits.failures) return;
    if (!this.ports.baseline) throw new Error('Missing night baseline check');
    this.control.record('baseline recheck', { detail: this.run.failures?.cause });
    await this.ports.baseline();
    this.run.failures = undefined;
    this.control.record('baseline recovered', { detail: 'Baseline tests and typecheck passed; drop streak reset' });
  }

  private async execute(item: Item): Promise<void> {
    try {
      await this.ports.execute(item, {
        retry: this.control.retry, boundary: this.control.boundary, launch: this.control.launch,
        headClock: { now: this.control.clock.now, sleep: this.control.wait },
        explain: (verdict, file) => explainRejection(verdict, this.ports.ask, `${this.run.date}:${item.id}:${verdict.stage}:${item.reworks}`,
          this.ledger.clean, (event, data) => this.control.record(event, data), file),
      });
    } catch (error) {
      if (!(error instanceof JobStopped)) throw error;
      const latest = this.ledger.item(item.id, this.run.date)!;
      const status = latest.outcome === 'merged' ? 'merged' : 'dropped';
      this.ledger.save(latest, { status, disposition: error.disposition, reason: error.message,
        failureCause: error.disposition ?? error.message });
      this.control.record(error.disposition ?? 'dropped', { detail: error.message });
    }
  }

  private async runActive(): Promise<void> {
    const item = this.ledger.item(this.run.active!, this.run.date);
    if (!item) throw new Error('Active job is missing from the ledger');
    if (!terminal(item.status)) {
      this.control.boundary();
      await this.execute(item);
    }
    const latest = this.ledger.item(item.id, this.run.date)!;
    if (!terminal(latest.status)) throw new Error('Job execution returned without an outcome');
    if (latest.status === 'dropped' && !latest.disposition) {
      this.control.dropped(latest.failureCause ?? latest.reason ?? 'unknown', latest.id);
    } else if (latest.disposition !== 'blocked') this.run.failures = undefined;
    this.run.active = undefined;
    this.run.rescan = latest.status !== 'merged' || !latest.branchRefreshed;
    this.control.save();
  }
}
