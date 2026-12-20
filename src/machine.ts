import { setTimeout as delay } from 'node:timers/promises';
import type { Ops } from './item-operations.ts';
import { Ledger } from './ledger.ts';
import type { Item, Step } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { itemBranch, planSchema, terminal, verdictSchema, type Check, type Plan, type PR, type Verdict, witnessPath } from './model.ts';
import { evidence } from './evidence.ts';
import { UnsafeGitRef } from './git.ts';
import { Halt, healthy, JobStopped, NightStop, Outage, retryService } from './service.ts';
import type { Health, Pause, Retry } from './service.ts';
import { issueKeys } from './jobs.ts';
import { permissionRefused, tirionOutage, type Edit } from './tirion.ts';

export type MachineControls = { retry?: Retry; boundary?: () => void; launch?: () => void;
  afterMergeDispatch?: () => Promise<unknown>;
  explain?: (verdict: Verdict, file: string) => Promise<string | undefined>;
  headClock?: { now(): number; sleep(ms: number): Promise<unknown> } };

export const maxReworks = 2;
const edited = (ok: boolean, detail: string): Check => ({ name: 'Tirion edit', ok, detail });
const gateCheck = (ok: boolean, detail: string): Check => ({ name: 'SonarQube exact-commit gate', ok, detail });

export class Machine {
  readonly ledger: Ledger;
  readonly ops: Ops;
  readonly item: Item;
  readonly plan: Plan;
  readonly night: string;
  readonly emit: Emit;
  readonly pause?: Pause;
  readonly controls: MachineControls;
  constructor(ledger: Ledger, ops: Ops, item: Item, night: string, emit: Emit, pause?: Pause, controls: MachineControls = {}) {
    this.ledger = ledger; this.ops = ops; this.item = item;
    this.plan = planSchema.parse(item.plan); this.night = night; this.emit = emit; this.pause = pause; this.controls = controls;
  }
  service<T>(name: string, action: () => T | Promise<T>, health: Health | undefined = this.ops.githubHealth): Promise<T> {
    const effect = () => this.effect(name, action);
    if (this.controls.retry) return this.controls.retry(name, effect, health);
    return retryService(name, effect,
      detail => this.record('service retry', { detail: evidence(detail, this.ledger.clean) }), this.pause);
  }
  record(event: string, data: Record<string, unknown>): void {
    this.ledger.event(this.item.id, event, data);
    this.emit(event, { item: this.item.id, retryOf: this.item.retryOf, ...data });
  }
  save(update: Partial<Item>): void { this.ledger.save(this.item, update); }
  async effect<T>(name: string, action: () => Promise<T> | T): Promise<T> {
    this.ledger.event(this.item.id, 'intent', { name, step: this.item.step, reworks: this.item.reworks, pid: process.pid });
    try {
      const result = await action();
      this.ledger.event(this.item.id, 'effect result', { name, ok: true });
      return result;
    } catch (error) {
      const detail = evidence(message(error), this.ledger.clean);
      this.ledger.event(this.item.id, 'effect result', { name, ok: false, detail });
      if (error instanceof NightStop || error instanceof Outage || error instanceof Halt || error instanceof JobStopped) throw error;
      throw new Error(detail);
    }
  }
  async step(step: Step, attempt?: number): Promise<void> {
    if (terminal(this.item.status) || this.item.step !== step || (attempt !== undefined && this.item.reworks !== attempt)) return;
    this.controls.boundary?.();
    this.record('step-start', { step, attempt });
    const start = Date.now();
    try {
      await this[step]();
      this.record('step-end', { step, attempt, ms: Date.now() - start });
    } catch (error) {
      if (error instanceof JobStopped) await this.cleanupStoppedJob();
      this.record('step-error', { step, attempt, detail: message(error), ms: Date.now() - start });
      if (!(error instanceof UnsafeGitRef)) throw error;
      // A bad cleanup ref cannot undo a merge already confirmed by GitHub.
      const outcome = this.item.outcome === 'merged' ? 'merged' : 'dropped';
      this.save({ step: 'close', status: outcome, outcome, reason: error.message, failureCause: error.message });
    }
  }
  private async cleanupStoppedJob(): Promise<void> {
    try { await this.effect('remove stopped job worktrees', () => this.ops.close(this.plan)); }
    catch (error) { this.record('worktree cleanup unavailable', { detail: message(error) }); }
  }
  async verdict(stage: 'witness' | 'fix' | 'gate', checks: Check[], coverageOnly = false): Promise<boolean> {
    const failed = checks.filter(check => !check.ok);
    const detail = evidence(failed.map(check => check.detail).join('\n'), this.ledger.clean);
    const explanation = failed.length === 0 ? `${stage} checks passed`
      : detail.trim() ? detail : this.item.reason ?? this.item.priorReason ?? `${stage} checks failed without details`;
    const verdict = verdictSchema.parse({ itemId: this.plan.itemId, stage, ok: failed.length === 0, checks, explanation });
    this.record('handoff', { verdict });
    if (verdict.ok) return true;
    const witnessType = failed.some(check => check.name === 'typecheck' && check.witnessDiagnostic);
    const witnessRetry = stage === 'witness' || coverageOnly || witnessType;
    const permanent = failed.some(check => check.name === 'emitted JavaScript');
    const advice = permanent ? undefined : failed.some(check => check.detail === 'Tirion permission refused')
      ? 'Use only file reading and editing tools, with no shell commands. Read only inside this folder; do not open node_modules.'
      : await this.controls.explain?.({ ...verdict, stage: witnessRetry ? 'witness' : stage }, witnessRetry ? witnessPath(this.plan) : this.plan.file);
    const cause = `${stage}: ${failed.map(check => check.name === 'Tirion edit' ? check.detail : check.name).join(', ')}`;
    if (permanent || this.item.reworks >= maxReworks) this.save({ step: 'close', outcome: 'dropped', reason: explanation, advice, failureCause: cause });
    else {
      this.save({ step: witnessRetry ? 'pin' : 'fix', reworks: this.item.reworks + 1, reason: explanation, advice,
        ...(coverageOnly || witnessType || (stage === 'witness' && this.item.witnessSha && failed.some(check => check.name === 'typecheck'))
          ? { pinBase: this.item.witnessSha, priorFixHead: this.item.fixSha ?? this.item.priorFixHead,
          existingChecks: undefined, witnessHash: undefined, witnessChecks: undefined } : {}),
        fixBase: witnessRetry ? undefined : this.item.fixSha ?? this.item.fixBase,
        fixBaseBlob: witnessRetry ? undefined : this.item.fixBlob ?? this.item.fixBaseBlob,
        fixBlob: undefined, fixSha: undefined, gatedSha: undefined, analysisId: undefined,
        mergeStarted: false, gateResult: undefined, fixChecks: undefined });
      this.record('retry', { detail: explanation, reworks: this.item.reworks });
    }
    return false;
  }
  async prepare(): Promise<void> {
    await this.effect('prepare worktree', () => this.ops.prepare(this.item, this.plan));
    this.save({ status: 'claimed', step: 'pin' });
  }
  async edit(stage: 'pin' | 'fix'): Promise<Check> {
    const attempt = async () => {
      this.controls.launch?.();
      const result = await this.effect('Tirion edit', () => this.ops.edit(stage, this.item, this.plan));
      this.record('Tirion result', { stage, ...result });
      await this.checkEditService(result, stage);
      return result;
    };
    const result = this.controls.retry ? await this.controls.retry('Tirion edit', attempt) : await this.retryEdit(attempt);
    if (result.timedOut) return edited(false, 'Tirion attempt timed out');
    if (permissionRefused(result)) return edited(false, 'Tirion permission refused');
    if (result.code !== 0) return edited(false, `Tirion failed (exit ${result.code ?? 'unknown'}); health check passed`);
    const diff = this.ops.validate(stage, this.item, this.plan);
    if (!diff.ok) return diff;
    return result.receipt?.exit_code === 0 && result.receipt.outcome.status === 'completed'
      ? diff : edited(false, 'Tirion did not return a valid completed result');
  }
  private async checkEditService(result: Edit, stage: 'pin' | 'fix'): Promise<void> {
    if (result.timedOut || permissionRefused(result)) return;
    const outage = tirionOutage(result);
    const detail = result.error ? `: ${result.error}` : '';
    if (outage) throw new Outage(outage + detail);
    if (result.code === 0) return;
    this.controls.launch?.();
    const ok = await healthy(() => this.ops.tirionHealth?.(this.plan) ?? false);
    this.record('Tirion health', { stage, ok });
    if (!ok) throw new Outage(`Tirion health check failed after an unsuccessful exit${detail}`);
  }
  private async retryEdit<T>(attempt: () => Promise<T>): Promise<T> {
    let first = await attempt().catch(error => {
      if (error instanceof Outage) return error;
      throw error;
    });
    if (first instanceof Outage) {
      const failure = first;
      let initial = true;
      first = await this.service('Tirion edit', () => {
        if (initial) { initial = false; throw failure; }
        return attempt();
      });
    }
    return first;
  }
  async pin(): Promise<void> {
    if (this.plan.proof === 'type-only' && !this.item.pinBase) {
      this.save({ witnessSha: this.item.base, status: 'witnessed', step: 'fix' });
      return;
    }
    if (this.item.reworks === 0) {
      const existing = await this.effect('probe existing tests', () => this.ops.existing(this.item, this.plan));
      this.record('existing tests', { checks: existing });
      if (existing.length && existing.every(check => check.ok)) {
        this.save({ existingChecks: existing, witnessSha: this.item.base, step: 'prove' });
        return;
      }
    }
    const check = await this.edit('pin');
    if (!check.ok) { await this.verdict('witness', [check]); return; }
    const commit = await this.effect('commit witness checkpoint', () => this.ops.pinCommit(this.plan));
    this.save({ witnessSha: commit.sha, witnessHash: commit.hash, step: 'prove' });
  }
  async prove(): Promise<void> {
    const checks = this.item.existingChecks ?? await this.effect('prove witness', () => this.ops.prove(this.item, this.plan));
    if (await this.verdict('witness', checks)) this.save({ witnessChecks: checks, status: 'witnessed', step: 'fix' });
  }
  async fix(): Promise<void> {
    const check = await this.edit('fix');
    if (!check.ok) { await this.verdict('fix', [check]); return; }
    const fixBlob = await this.effect('record fix snapshot', () => this.ops.snapshot(this.plan));
    this.save({ fixBlob, status: 'fixed', step: 'recheck' });
  }
  async recheck(): Promise<void> {
    const checks = await this.effect('recheck fix', () => this.ops.recheck(this.item, this.plan));
    if (await this.verdict('fix', checks)) this.save({ fixChecks: checks, step: 'gate' });
  }
  validatePR(pr: PR): void {
    if (pr.isCrossRepository || pr.baseRefName !== this.night || pr.headRefName !== itemBranch(this.plan, this.item.date) ||
        (this.item.pr !== undefined && pr.number !== this.item.pr)) throw new JobStopped('PR moved: unexpected head or base identity');
  }
  private readPR(number: number): PR {
    const pr = this.ops.pr(number);
    this.validatePR(pr);
    return pr;
  }
  private async requireOpenHead(pr: PR, sha: string): Promise<void> {
    if (pr.state === 'OPEN' && pr.headRefOid === sha) return;
    if (pr.state === 'OPEN' && this.item.pushedHeads?.includes(pr.headRefOid)) {
      throw new JobStopped('PR head is still showing an earlier Alibi commit; no scan or merge', 'blocked');
    }
    if (pr.state === 'OPEN' && !pr.isDraft) await this.service('restore draft after head move', () => this.ops.draft(pr));
    throw new JobStopped('PR head moved or PR closed; dropped without merging or spending a rework');
  }
  private async waitForHead(number: number, sha: string): Promise<PR> {
    const { now, sleep } = this.controls.headClock ?? { now: Date.now, sleep: this.pause ?? delay };
    const deadline = now() + 60_000;
    while (true) {
      const pr = await this.service('read PR for gate', () => this.readPR(number));
      if (pr.state !== 'OPEN' || pr.headRefOid === sha || !this.item.pushedHeads?.includes(pr.headRefOid)) {
        await this.requireOpenHead(pr, sha);
        return pr;
      }
      this.controls.boundary?.();
      const remaining = deadline - now();
      if (remaining <= 0) throw new JobStopped('PR head did not update within 60 seconds; no scan or merge', 'blocked');
      const ms = Math.min(2_000, remaining);
      this.record('PR head propagation wait', { expected: sha, observed: pr.headRefOid, ms });
      await sleep(ms);
    }
  }
  async gate(): Promise<void> {
    const { item, plan, ops } = this;
    if (!item.fixSha) this.save({ fixSha: await this.effect('commit verified fix', () => ops.fixCommit(item, plan)) });
    const sha = item.fixSha!;
    if (!item.pr || !item.gateResult) {
      // Persist the intended push before the effect so a lost response cannot erase our head history.
      this.save({ pushedHeads: [...new Set([...(item.pushedHeads ?? []), ...(item.pr && item.fixBase ? [item.fixBase] : []), sha])] });
      await this.service('push verified fix', () => ops.push(item, plan));
      if (!item.pr) {
        const opened = await this.service('open or reuse draft', () => ops.open(item, plan));
        this.validatePR(opened);
        this.save({ pr: opened.number, prUrl: opened.url });
      }
    }
    const number = item.pr!;
    const pr = await this.waitForHead(number, sha);
    if (!pr.isDraft) throw new JobStopped('PR is no longer a draft');
    if (!item.gateResult) {
      const result = await this.service('scan exact PR commit', async () => {
        const verdict = await ops.gate(item, plan, pr);
        if (verdict.sha !== sha || !verdict.analysisId) throw new Error('Gate response did not match the fix commit');
        return verdict.ok ? verdict : { ...verdict, detail: evidence(verdict.detail, this.ledger.clean) };
      }, () => ops.sonarHealth?.() ?? false);
      this.save({ gateResult: result });
      this.record('gate result', result);
    }
    const result = item.gateResult!;
    if (result.sha !== sha || !result.analysisId) throw new Error('Saved gate verdict does not match the fix commit');
    const current = await this.waitForHead(number, sha);
    await this.service('update PR review', () => ops.review(item, plan, current));
    if (!result.ok) {
      await this.service('leave rejected draft', async () => ops.reject(await this.waitForHead(number, sha)));
      await this.verdict('gate', [gateCheck(false, result.detail)], result.coverageOnly === true);
      return;
    }
    await this.service('remove stale rejection label', () => ops.clearRejection(number));
    await this.verdict('gate', [gateCheck(true, 'Scanner and exact-analysis API both returned OK')]);
    this.save({ gatedSha: result.sha, analysisId: result.analysisId, status: 'gated', step: 'merge' });
  }
  async merge(): Promise<void> {
    const { pr, gatedSha } = this.item;
    if (!pr || !gatedSha || gatedSha !== this.item.fixSha || !this.item.analysisId) throw new Error('No exact-commit gate authorization');
    const current = await this.service('squash merge exact SHA', async () => {
      const observed = await this.tryMerge(pr, gatedSha);
      if (observed.state !== 'OPEN' || observed.headRefOid === gatedSha) return observed;
      await this.waitForHead(pr, gatedSha);
      throw new Error('PR head recovered; re-read before attempting the exact-SHA merge');
    });
    if (current.state !== 'MERGED') await this.requireOpenHead(current, gatedSha);
    if (current.state !== 'MERGED' || current.headRefOid !== gatedSha || !this.item.mergeStarted) {
      throw new JobStopped('PR was merged externally or its merged head differs from the verified commit');
    }
    this.save({ outcome: 'merged', step: 'close', prUrl: current.url });
    this.record('merged on GitHub', { pr, sha: gatedSha, url: current.url });
  }
  private async tryMerge(number: number, sha: string): Promise<PR> {
    let pr = this.readPR(number);
    if (pr.state === 'MERGED') {
      if (this.item.mergeStarted && pr.headRefOid === sha) this.record('merge reconciled', { pr: number, sha });
      return pr;
    }
    if (pr.state !== 'OPEN' || pr.headRefOid !== sha) return pr;
    if (pr.isDraft) this.ops.ready(number);
    pr = this.readPR(number);
    if (pr.state !== 'OPEN' || pr.headRefOid !== sha) return pr;
    if (pr.isDraft) throw new Error('PR is still a draft after marking ready');
    this.controls.boundary?.();
    this.save({ mergeStarted: true });
    this.ledger.event(this.item.id, 'merge intent', { pr: number, sha, step: 'merge', attempt: this.item.reworks, pid: process.pid });
    this.ops.merge(number, sha, this.item, this.plan);
    // The drill may interrupt after dispatch but before the local result is read.
    await this.controls.afterMergeDispatch?.();
    const merged = this.readPR(number);
    if (merged.state === 'OPEN' && merged.headRefOid === sha) throw new Error('GitHub did not confirm the merge');
    return merged;
  }
  async close(): Promise<void> {
    const { outcome } = this.item;
    if (!outcome) throw new Error('Item cannot close without an outcome');
    if (outcome === 'merged' && this.item.issueClosed === undefined) {
      const result = await this.effect('rescan night and check all issues', () => this.ops.refresh(this.item));
      const keys = issueKeys(this.item);
      const closures = typeof result === 'boolean' ? { [keys[0]]: result } : result;
      const issueClosed = keys.every(key => closures[key] === true);
      this.save({ issueClosed, closures, branchRefreshed: true });
      for (const key of keys) this.record('issue after merge', { key, issueClosed: closures[key] === true });
    }
    if (outcome === 'merged' && !this.item.branchDeleted && this.ops.deleteBranch) {
      const deleted = await this.service('delete merged job branch', () => this.ops.deleteBranch!(this.plan, this.item.gatedSha!));
      this.save({ branchDeleted: deleted });
      this.record('branch cleanup', { deleted, detail: deleted ? 'Merged branch removed' : 'Remote branch moved; left unchanged' });
    }
    await this.effect('remove worktrees', () => this.ops.close(this.plan));
    this.record('outcome', { detail: [outcome, outcome === 'dropped' ? this.item.reason : undefined].filter(Boolean).join(': ') });
    this.save({ status: outcome });
  }
}
