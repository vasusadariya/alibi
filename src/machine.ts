import { setTimeout as delay } from 'node:timers/promises';
import type { Ops } from './item-operations.ts';
import { Ledger } from './ledger.ts';
import type { Item, Step } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { itemBranch, planSchema, terminal, verdictSchema } from './model.ts';
import type { Check, Plan, PR } from './model.ts';
import { evidence } from './evidence.ts';
import { retryService } from './service.ts';
import type { Pause } from './service.ts';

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
  constructor(ledger: Ledger, ops: Ops, item: Item, night: string, emit: Emit, pause?: Pause) {
    this.ledger = ledger; this.ops = ops; this.item = item;
    this.plan = planSchema.parse(item.plan); this.night = night; this.emit = emit; this.pause = pause;
  }
  service<T>(name: string, action: () => T | Promise<T>): Promise<T> {
    return retryService(name, () => this.effect(name, action),
      detail => this.record('service retry', { detail: evidence(detail, this.ledger.clean) }), this.pause);
  }
  record(event: string, data: Record<string, unknown>): void {
    this.ledger.event(this.item.id, event, data);
    this.emit(event, { item: this.item.id, ...data });
  }
  save(update: Partial<Item>): void { this.ledger.save(this.item, update); }
  async effect<T>(name: string, action: () => Promise<T> | T): Promise<T> {
    this.ledger.event(this.item.id, 'intent', { name, step: this.item.step, reworks: this.item.reworks });
    try {
      const result = await action();
      this.ledger.event(this.item.id, 'effect result', { name, ok: true });
      return result;
    } catch (error) {
      const detail = evidence(message(error), this.ledger.clean);
      this.ledger.event(this.item.id, 'effect result', { name, ok: false, detail });
      throw new Error(detail);
    }
  }
  async step(step: Step, attempt?: number): Promise<void> {
    if (terminal(this.item.status) || this.item.step !== step || (attempt !== undefined && this.item.reworks !== attempt)) return;
    this.record('step-start', { step, attempt });
    const start = Date.now();
    try {
      await this[step]();
      this.record('step-end', { step, attempt, ms: Date.now() - start });
    } catch (error) {
      this.record('step-error', { step, attempt, detail: message(error), ms: Date.now() - start });
      throw error;
    }
  }
  verdict(stage: 'witness' | 'fix' | 'gate', checks: Check[]): boolean {
    const failed = checks.filter(check => !check.ok);
    const explanation = evidence(failed.length ? failed.map(check => check.detail).join('\n') : `${stage} checks passed`, this.ledger.clean);
    const verdict = verdictSchema.parse({ itemId: this.plan.itemId, stage, ok: failed.length === 0, checks, explanation });
    this.record('handoff', { verdict });
    if (verdict.ok) return true;
    if (this.item.reworks >= maxReworks) this.save({ step: 'close', outcome: 'dropped', reason: explanation });
    else {
      this.save({ step: stage === 'witness' ? 'pin' : 'fix', reworks: this.item.reworks + 1, reason: explanation,
        fixBase: this.item.fixSha ?? this.item.fixBase, fixBaseBlob: this.item.fixBlob ?? this.item.fixBaseBlob,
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
    const run = () => this.effect('Tirion edit', () => this.ops.edit(stage, this.item, this.plan));
    let result = await run();
    for (let retry = 0; result.code === 75 && retry < 2; retry++) {
      this.record('retry', { detail: 'Tirion provider unreachable (75); retrying without spending a rework' });
      this.record('Tirion result', { stage, ...result });
      await delay(1_000 * (retry + 1));
      result = await run();
    }
    this.record('Tirion result', { stage, ...result });
    if (result.code === 75) throw new Error('Tirion provider remains unreachable; rerun to resume');
    if (result.code !== 0) return edited(false, `Tirion failed (exit ${result.code})`);
    const diff = this.ops.validate(stage, this.item, this.plan);
    if (!diff.ok) return diff;
    return result.receipt?.exit_code === 0 && result.receipt.outcome.status === 'completed'
      ? diff : edited(false, 'Tirion did not return a valid completed result');
  }
  async pin(): Promise<void> {
    if (this.item.reworks === 0) {
      const existing = await this.effect('probe existing tests', () => this.ops.existing(this.item, this.plan));
      this.record('existing tests', { checks: existing });
      if (existing.length && existing.every(check => check.ok)) {
        this.save({ existingChecks: existing, witnessSha: this.item.base, step: 'prove' });
        return;
      }
    }
    const check = await this.edit('pin');
    if (!check.ok) { this.verdict('witness', [check]); return; }
    const commit = await this.effect('commit witness checkpoint', () => this.ops.pinCommit(this.plan));
    this.save({ witnessSha: commit.sha, witnessHash: commit.hash, step: 'prove' });
  }
  async prove(): Promise<void> {
    const checks = this.item.existingChecks ?? await this.effect('prove witness', () => this.ops.prove(this.item, this.plan));
    if (this.verdict('witness', checks)) this.save({ witnessChecks: checks, status: 'witnessed', step: 'fix' });
  }
  async fix(): Promise<void> {
    const check = await this.edit('fix');
    if (!check.ok) { this.verdict('fix', [check]); return; }
    const fixBlob = await this.effect('record fix snapshot', () => this.ops.snapshot(this.plan));
    this.save({ fixBlob, status: 'fixed', step: 'recheck' });
  }
  async recheck(): Promise<void> {
    const checks = await this.effect('recheck fix', () => this.ops.recheck(this.item, this.plan));
    if (this.verdict('fix', checks)) this.save({ fixChecks: checks, step: 'gate' });
  }
  validatePR(pr: PR): void {
    if (pr.isCrossRepository || pr.baseRefName !== this.night || pr.headRefName !== itemBranch(this.plan) ||
        (this.item.pr !== undefined && pr.number !== this.item.pr)) throw new Error('Unexpected PR identity');
  }
  private readPR(number: number): PR {
    const pr = this.ops.pr(number);
    this.validatePR(pr);
    return pr;
  }
  private async requireOpenHead(pr: PR, sha: string): Promise<void> {
    if (pr.state === 'OPEN' && pr.headRefOid === sha) return;
    if (pr.state === 'OPEN' && !pr.isDraft) await this.service('restore draft after head move', () => this.ops.draft(pr));
    throw new Error('PR head moved or PR closed; stopped without merging or spending a rework');
  }
  async gate(): Promise<void> {
    const { item, plan, ops } = this;
    if (!item.fixSha) this.save({ fixSha: await this.effect('commit verified fix', () => ops.fixCommit(item, plan)) });
    const sha = item.fixSha!;
    if (!item.pr || !item.gateResult) {
      await this.service('push verified fix', () => ops.push(item, plan));
      if (!item.pr) {
        const opened = await this.service('open or reuse draft', () => ops.open(item, plan));
        this.validatePR(opened);
        this.save({ pr: opened.number });
      }
    }
    const number = item.pr!;
    const pr = await this.service('read PR for gate', () => this.readPR(number));
    await this.requireOpenHead(pr, sha);
    if (!pr.isDraft) throw new Error('Expected a draft PR for the gate');
    if (!item.gateResult) {
      const result = await this.service('scan exact PR commit', async () => {
        const verdict = await ops.gate(item, plan, pr);
        if (verdict.sha !== sha || !verdict.analysisId) throw new Error('Gate response did not match the fix commit');
        return verdict.ok ? verdict : { ...verdict, detail: evidence(verdict.detail, this.ledger.clean) };
      });
      this.save({ gateResult: result });
      this.record('gate result', result);
    }
    const result = item.gateResult!;
    if (result.sha !== sha || !result.analysisId) throw new Error('Saved gate verdict does not match the fix commit');
    const current = await this.service('confirm PR head after gate', () => this.readPR(number));
    await this.requireOpenHead(current, sha);
    await this.service('update PR review', () => ops.review(item, plan, current));
    if (!result.ok) {
      const latest = await this.service('leave rejected draft', () => {
        const draft = this.readPR(number);
        if (draft.state === 'OPEN' && draft.headRefOid === sha) ops.reject(draft);
        return draft;
      });
      await this.requireOpenHead(latest, sha);
      this.verdict('gate', [gateCheck(false, result.detail)]);
      return;
    }
    await this.service('remove stale rejection label', () => ops.clearRejection(number));
    this.verdict('gate', [gateCheck(true, 'Scanner and exact-analysis API both returned OK')]);
    this.save({ gatedSha: result.sha, analysisId: result.analysisId, status: 'gated', step: 'merge' });
  }
  async merge(): Promise<void> {
    const { pr, gatedSha } = this.item;
    if (!pr || !gatedSha || gatedSha !== this.item.fixSha || !this.item.analysisId) throw new Error('No exact-commit gate authorization');
    const current = await this.service('squash merge exact SHA', () => this.tryMerge(pr, gatedSha));
    if (current.state !== 'MERGED') await this.requireOpenHead(current, gatedSha);
    if (current.state !== 'MERGED' || current.headRefOid !== gatedSha || !this.item.mergeStarted) {
      throw new Error('GitHub has not confirmed an Alibi merge of the exact commit');
    }
    this.save({ outcome: 'merged', step: 'close' });
    this.record('merged on GitHub', { pr, sha: gatedSha, url: current.url });
  }
  private tryMerge(number: number, sha: string): PR {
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
    this.save({ mergeStarted: true });
    this.ops.merge(number, sha);
    const merged = this.readPR(number);
    if (merged.state === 'OPEN' && merged.headRefOid === sha) throw new Error('GitHub did not confirm the merge');
    return merged;
  }
  async close(): Promise<void> {
    const { outcome } = this.item;
    if (!outcome) throw new Error('Item cannot close without an outcome');
    if (outcome === 'merged' && !this.item.branchRefreshed) {
      const issueClosed = await this.effect('rescan night and check issue', () => this.ops.refresh(this.item));
      this.save({ issueClosed, branchRefreshed: true });
      this.record('issue after merge', { issueClosed, detail: issueClosed ? 'Original issue closed' : 'Original issue not confirmed closed' });
    }
    await this.effect('remove worktrees', () => this.ops.close(this.plan));
    this.record('outcome', { detail: [outcome, outcome === 'dropped' ? this.item.reason : undefined].filter(Boolean).join(': ') });
    this.save({ status: outcome });
  }
}
