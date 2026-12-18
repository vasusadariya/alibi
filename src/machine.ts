import { setTimeout as delay } from 'node:timers/promises';
import type { Ops } from './item-operations.ts';
import { Ledger } from './ledger.ts';
import type { Item, Step } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { itemBranch, planSchema, terminal, verdictSchema } from './model.ts';
import type { Check, Plan, PR } from './model.ts';
import type { Gate } from './sonar.ts';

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
  constructor(ledger: Ledger, ops: Ops, item: Item, night: string, emit: Emit) {
    this.ledger = ledger; this.ops = ops; this.item = item;
    this.plan = planSchema.parse(item.plan); this.night = night; this.emit = emit;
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
      this.ledger.event(this.item.id, 'effect result', { name, ok: false, detail: message(error) });
      throw new Error(this.ledger.clean(message(error)));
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
    const explanation = this.ledger.clean(failed.length ? failed.map(check => check.detail).join('; ') : `${stage} checks passed`);
    const verdict = verdictSchema.parse({ itemId: this.plan.itemId, stage, ok: failed.length === 0, checks, explanation });
    this.record('handoff', { verdict });
    if (verdict.ok) return true;
    if (this.item.reworks >= maxReworks) this.save({ step: 'close', outcome: 'dropped', reason: explanation });
    else {
      this.save({ step: stage === 'witness' ? 'pin' : 'fix', reworks: this.item.reworks + 1, reason: explanation,
        fixBase: this.item.fixSha ?? this.item.fixBase, fixBaseBlob: this.item.fixBlob ?? this.item.fixBaseBlob,
        fixBlob: undefined, fixSha: undefined, gatedSha: undefined, analysisId: undefined,
        mergeStarted: false });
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
    if (this.verdict('witness', checks)) this.save({ status: 'witnessed', step: 'fix' });
  }
  async fix(): Promise<void> {
    const check = await this.edit('fix');
    if (!check.ok) { this.verdict('fix', [check]); return; }
    const fixBlob = await this.effect('record fix snapshot', () => this.ops.snapshot(this.plan));
    this.save({ fixBlob, status: 'fixed', step: 'recheck' });
  }
  async recheck(): Promise<void> {
    const checks = await this.effect('recheck fix', () => this.ops.recheck(this.item, this.plan));
    if (this.verdict('fix', checks)) this.save({ step: 'gate' });
  }
  validatePR(pr: PR): void {
    if (pr.isCrossRepository || pr.baseRefName !== this.night || pr.headRefName !== itemBranch(this.plan) ||
        (this.item.pr !== undefined && pr.number !== this.item.pr)) throw new Error('Unexpected PR identity');
  }
  async gateReject(detail: string, pr?: PR): Promise<void> {
    if (pr?.state === 'OPEN') {
      this.validatePR(pr);
      await this.effect('leave rejected draft', () => this.ops.reject(pr));
    }
    this.verdict('gate', [gateCheck(false, detail)]);
  }
  async gate(): Promise<void> {
    let pr: PR | undefined;
    let result: Gate;
    try {
      if (!this.item.fixSha) {
        const fixSha = await this.effect('commit verified fix', () => this.ops.fixCommit(this.item, this.plan));
        this.save({ fixSha });
      }
      await this.effect('push verified fix', () => this.ops.push(this.item, this.plan));
      const published = await this.effect('open or reuse draft', () => this.ops.open(this.plan));
      this.validatePR(published);
      this.save({ pr: published.number });
      const current = this.ops.pr(published.number);
      this.validatePR(current);
      pr = current;
      if (pr.state !== 'OPEN' || !pr.isDraft || pr.headRefOid !== this.item.fixSha) {
        result = { ok: false, detail: 'Expected an open draft at the exact fix commit' };
      } else result = await this.effect('scan exact PR commit', () => this.ops.gate(this.item, this.plan, current));
    } catch (error) {
      result = { ok: false, detail: message(error) };
    }
    if (!result.ok || result.sha !== this.item.fixSha || !result.analysisId) {
      if (!pr && this.item.pr !== undefined) {
        const current = this.ops.pr(this.item.pr);
        this.validatePR(current);
        pr = current;
      }
      await this.gateReject(result.ok ? 'Gate response did not match the fix commit' : result.detail, pr);
      return;
    }
    this.record('gate result', { sha: result.sha, analysisId: result.analysisId, ok: true });
    this.verdict('gate', [gateCheck(true, 'Scanner and exact-analysis API both returned OK')]);
    this.save({ gatedSha: result.sha, analysisId: result.analysisId, status: 'gated', step: 'merge' });
  }
  async merge(): Promise<void> {
    const { pr, gatedSha } = this.item;
    if (!pr || !gatedSha || gatedSha !== this.item.fixSha || !this.item.analysisId) throw new Error('No exact-commit gate authorization');
    const read = () => {
      const current = this.ops.pr(pr);
      this.validatePR(current);
      return current;
    };
    let current = read();
    if (current.state === 'MERGED') {
      if (!this.item.mergeStarted || current.headRefOid !== gatedSha) throw new Error('Unexpected externally merged PR');
      this.record('merge reconciled', { pr, sha: gatedSha });
    } else {
      if (current.state !== 'OPEN' || current.headRefOid !== gatedSha) {
        await this.gateReject('PR head moved or PR closed after the gate; no merge', current);
        return;
      }
      if (current.isDraft) await this.effect('mark PR ready', () => this.ops.ready(pr));
      current = read();
      if (current.state !== 'OPEN' || current.headRefOid !== gatedSha || current.isDraft) {
        await this.gateReject('PR changed after marking ready; no merge', current);
        return;
      }
      this.save({ mergeStarted: true });
      try { await this.effect('squash merge exact SHA', () => this.ops.merge(pr, gatedSha)); }
      catch (error) {
        current = read();
        if (current.state === 'OPEN' && current.headRefOid !== gatedSha) {
          await this.gateReject('PR head moved during merge; no merge', current);
          return;
        }
        throw error;
      }
      current = read();
      if (current.state !== 'MERGED' || current.headRefOid !== gatedSha) throw new Error('GitHub has not confirmed the exact-commit merge');
    }
    this.save({ outcome: 'merged', step: 'close' });
    this.record('merged on GitHub', { pr, sha: gatedSha, url: current.url });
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
