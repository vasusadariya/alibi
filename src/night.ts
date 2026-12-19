import { ensureNight } from './git.ts';
import type { Trees } from './git.ts';
import type { Checks } from './checks.ts';
import type { Sonar } from './sonar.ts';
import type { Item, Ledger, Run } from './ledger.ts';
import type { Emit } from './log.ts';
import { nightBranch } from './model.ts';
import { Halt, retryService } from './service.ts';
import type { Health, Retry } from './service.ts';
import { issueKeys } from './jobs.ts';
import { evidence } from './evidence.ts';

type NightDependencies = { trees: Trees; checks: Checks; sonar: Sonar; ledger: Ledger; emit: Emit; lcov: string; retry?: Retry; run?: Run; githubHealth?: Health; checkPower?: () => void };

export function localDate(now = new Date()): string {
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export class NightRun {
  readonly date: string;
  readonly branch: string;
  readonly deps: NightDependencies;
  constructor(date: string, deps: NightDependencies) {
    this.date = date; this.branch = nightBranch(date); this.deps = deps;
  }
  private service<T>(name: string, action: () => T | Promise<T>, health: Health | undefined = () => this.deps.sonar.health()): Promise<T> {
    if (this.deps.retry) return this.deps.retry(name, action, health);
    return retryService(name, action, text => {
      const data = { step: 'night branch', detail: evidence(text, this.deps.ledger.clean) };
      this.deps.ledger.event(null, 'service retry', data);
      this.deps.emit('service retry', data);
    });
  }
  issues() { return this.service('list night issues', () => this.deps.sonar.issues(this.branch)); }
  async checkout(mode: 'list' | 'item' | 'refresh' | 'current' | 'baseline'): Promise<{ root: string; sha: string }> {
    const { trees, checks, sonar, ledger, emit, lcov } = this.deps;
    const run = this.deps.run ?? ledger.run(this.date);
    const state = run ?? ledger.snapshot(this.date);
    const save = () => { if (run) ledger.saveRun(run); else ledger.saveSnapshot(state); };
    const record = (event: string, detail: string) => {
      const data = { step: 'night branch', detail, branch: this.branch };
      ledger.event(null, event, data);
      emit(event, data);
    };
    record('step-start', 'Prepare night branch');
    ledger.event(null, 'intent', { name: 'create or fetch night branch', branch: this.branch });
    const sha = await this.service('create or fetch night branch', () => ensureNight(trees.target, this.branch), this.deps.githubHealth);
    const root = trees.open('night', sha);
    ledger.event(null, 'effect result', { name: 'open night branch worktree', sha });
    let coverage: string | undefined;
    if (mode === 'baseline' || (mode === 'item' && !state.baseline)) {
      await this.checkBaseline(root, record);
      state.baseline = sha;
      save();
      coverage = lcov;
    }
    if (mode === 'baseline') return { root, sha };
    if (mode === 'refresh') {
      const tests = await checks.tests(root, undefined, lcov);
      if (tests.ok) coverage = lcov;
      else record('post-merge tests failed', tests.detail);
    }
    if (mode === 'list' || mode === 'refresh' || state.scanned !== sha || coverage) {
      record('step-start', 'Scan night branch and confirm LONG classification');
      ledger.event(null, 'intent', { name: 'scan night branch', sha });
      await this.service('scan night branch', () => {
        this.deps.checkPower?.();
        return sonar.branch(root, sha, this.branch, coverage);
      });
      state.scanned = sha;
      save();
      ledger.event(null, 'effect result', { name: 'scan night branch', sha });
      record('step-end', 'Night branch scanned and confirmed LONG');
    }
    record('step-end', 'Night branch ready');
    return { root, sha };
  }
  private async checkBaseline(root: string, record: (event: string, detail: string) => void): Promise<void> {
    const { checks, lcov } = this.deps;
    record('step-start', 'Check night branch baseline');
    const tests = await checks.tests(root, undefined, lcov);
    const typecheck = checks.typecheck(root);
    if (tests.ok && typecheck.ok) {
      record('step-end', 'Baseline tests and typecheck passed');
      return;
    }
    const reason = [tests, typecheck].filter(check => !check.ok).map(check => check.detail).join('; ');
    record('baseline failure', reason);
    throw new Halt(`Night branch baseline failed: ${reason}`);
  }
  async refresh(item: Item): Promise<Record<string, boolean>> {
    if (!item.branchRefreshed) await this.checkout('refresh');
    const closures: Record<string, boolean> = { ...item.closures };
    this.deps.ledger.save(item, { branchRefreshed: true });
    for (const key of issueKeys(item)) {
      if (Object.hasOwn(closures, key)) continue;
      closures[key] = await this.service('check issue closure', () => this.deps.sonar.closed(this.branch, key));
      this.deps.ledger.save(item, { closures: { ...closures } });
    }
    return closures;
  }
}
