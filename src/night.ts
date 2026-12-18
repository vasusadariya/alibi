import { ensureNight } from './git.ts';
import type { Trees } from './git.ts';
import type { Checks } from './checks.ts';
import type { Sonar } from './sonar.ts';
import type { Ledger } from './ledger.ts';
import type { Emit } from './log.ts';
import { nightBranch } from './model.ts';
import { retryService } from './service.ts';
import { evidence } from './evidence.ts';

type NightDependencies = { trees: Trees; checks: Checks; sonar: Sonar; ledger: Ledger; emit: Emit; lcov: string };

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
  private service<T>(name: string, action: () => T | Promise<T>): Promise<T> {
    return retryService(name, action, text => {
      const data = { step: 'night branch', detail: evidence(text, this.deps.ledger.clean) };
      this.deps.ledger.event(null, 'service retry', data);
      this.deps.emit('service retry', data);
    });
  }
  issues() { return this.service('list night issues', () => this.deps.sonar.issues(this.branch)); }
  async checkout(mode: 'list' | 'item' | 'refresh'): Promise<{ root: string; sha: string }> {
    const { trees, checks, sonar, ledger, emit, lcov } = this.deps;
    const state = ledger.night(this.date);
    const record = (event: string, detail: string) => {
      const data = { step: 'night branch', detail, branch: this.branch };
      ledger.event(null, event, data);
      emit(event, data);
    };
    record('step-start', 'Prepare night branch');
    ledger.event(null, 'intent', { name: 'create or fetch night branch', branch: this.branch });
    const sha = await this.service('create or fetch night branch', () => ensureNight(trees.target, this.branch));
    const root = trees.open('night', sha);
    ledger.event(null, 'effect result', { name: 'open night branch worktree', sha });
    let coverage: string | undefined;
    if (mode === 'item' && !state.baseline) {
      record('step-start', 'Check baseline before claiming an item');
      const tests = await checks.tests(root, undefined, lcov);
      const typecheck = checks.typecheck(root);
      if (!tests.ok || !typecheck.ok) {
        const reason = [tests, typecheck].filter(check => !check.ok).map(check => check.detail).join('; ');
        record('baseline failure', reason);
        throw new Error(`Night branch baseline failed: ${reason}`);
      }
      state.baseline = sha;
      ledger.saveNight(state);
      coverage = lcov;
      record('step-end', 'Baseline tests and typecheck passed');
    }
    if (mode === 'refresh') {
      const tests = await checks.tests(root, undefined, lcov);
      if (tests.ok) coverage = lcov;
      else record('post-merge tests failed', tests.detail);
    }
    if (mode !== 'item' || state.scanned !== sha || coverage) {
      record('step-start', 'Scan night branch and confirm LONG classification');
      ledger.event(null, 'intent', { name: 'scan night branch', sha });
      await this.service('scan night branch', () => sonar.branch(root, sha, this.branch, coverage));
      ledger.saveNight({ ...state, scanned: sha });
      ledger.event(null, 'effect result', { name: 'scan night branch', sha });
      record('step-end', 'Night branch scanned and confirmed LONG');
    }
    record('step-end', 'Night branch ready');
    return { root, sha };
  }
  async refresh(key: string): Promise<boolean> {
    await this.checkout('refresh');
    return this.service('check issue closure', () => this.deps.sonar.closed(this.branch, key));
  }
}
