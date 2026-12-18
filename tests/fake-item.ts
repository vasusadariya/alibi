import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Ops } from '../src/item-operations.ts';
import { Ledger } from '../src/ledger.ts';
import type { Item } from '../src/ledger.ts';
import { Machine } from '../src/machine.ts';
import type { MachineControls } from '../src/machine.ts';
import { prReview } from '../src/pr-review.ts';
import type { Review } from '../src/pr-review.ts';
import { redact } from '../src/config.ts';
import type { Check, Plan, PR } from '../src/model.ts';
import { runOne } from '../src/workflow.ts';

export const fixSha = 'a'.repeat(40);
export const otherSha = 'b'.repeat(40);
export const night = 'branch-night-2026-12-20';
export const good: Check = { name: 'good', ok: true, detail: 'checks passed' };
const plan: Plan = {
  itemId: '1234567890abcdef', issueKey: 'issue-1', rule: 'typescript:S1', file: 'src/example.ts', line: 1,
  functionName: 'example', risk: 'medium', preserve: 'preserve behavior', message: 'Simplify the example',
};

export function fakeItem(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'alibi-unit-'));
  const fixture = openFakeItem(root);
  t.after(() => { fixture.close(); rmSync(root, { recursive: true, force: true }); });
  return fixture;
}

export function openFakeItem(root: string) {
  const path = join(root, 'ledger.sqlite');
  const omega = join(root, 'omega.sqlite');
  const clean = (text: string) => redact(text, ['fake-secret']);
  let ledger = new Ledger(path, clean);
  const calls = { merges: [] as string[], rejections: 0, edits: 0, refreshes: 0, closes: 0, prepares: 0, gates: 0,
    cleared: 0, reviews: [] as Review[], backoff: [] as number[] };
  const item: Item = { id: plan.itemId, issueKey: plan.issueKey, status: 'queued', step: 'prepare', reworks: 0, base: otherSha, plan };
  const pr: PR = { number: 1, baseRefName: night, headRefName: `alibi/${plan.itemId}`, headRefOid: fixSha,
    state: 'OPEN', isDraft: true, isCrossRepository: false, url: 'https://github.com/example/example/pull/1' };
  const ops: Ops = {
    prepare: () => { calls.prepares++; },
    existing: async () => [{ name: 'mutants', ok: false, detail: 'existing tests weak' }],
    edit: async () => { calls.edits++; return { started: true, code: 0, receipt: {
      outcome: { status: 'completed' }, exit_code: 0, session_id: 'session-fake', effective_model: 'fake',
      tools: {}, permissions: {}, usage: {},
    } }; },
    validate: () => good,
    pinCommit: () => ({ sha: otherSha, hash: 'witness' }),
    snapshot: () => otherSha,
    fixCommit: () => fixSha,
    prove: async () => [good],
    recheck: async () => [good],
    push: () => {},
    open: (item, plan) => { calls.reviews.push(prReview('example', night, item, plan, clean)); return { ...pr }; },
    review: (item, plan) => { calls.reviews.push(prReview('example', night, item, plan, clean)); },
    clearRejection: () => { calls.cleared++; },
    pr: () => ({ ...pr }),
    gate: async () => { calls.gates++; return { ok: true, sha: fixSha, analysisId: 'analysis-1' }; },
    reject: () => { calls.rejections++; pr.isDraft = true; },
    draft: () => { pr.isDraft = true; },
    ready: () => { pr.isDraft = false; },
    merge: (_number, sha) => { calls.merges.push(sha); pr.state = 'MERGED'; },
    refresh: async () => { calls.refreshes++; return true; },
    close: () => { calls.closes++; },
  };
  const logs: string[] = [];
  if (!ledger.item(item.id)) ledger.save(item);
  const saved = () => ledger.item(item.id)!;
  return {
    root, ops, pr, item, calls, logs, saved,
    close: () => ledger.close(),
    run: (controls?: MachineControls) => runOne(omega,
      new Machine(ledger, ops, saved(), night, event => logs.push(event), async ms => calls.backoff.push(ms), controls)),
    restart() { ledger.close(); ledger = new Ledger(path, clean); },
    update: (updates: Partial<Item>) => ledger.save(saved(), updates),
  };
}
