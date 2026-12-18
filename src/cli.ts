import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Checks } from './checks.ts';
import { readConfig, redact } from './config.ts';
import { GitHub } from './github.ts';
import { Trees } from './git.ts';
import { operations } from './item-operations.ts';
import { Ledger } from './ledger.ts';
import type { Item } from './ledger.ts';
import { checkTestLock, claimLock } from './lock.ts';
import { createLog, message } from './log.ts';
import type { Clean, Emit } from './log.ts';
import { Machine } from './machine.ts';
import { itemId, terminal } from './model.ts';
import type { Issue } from './model.ts';
import { inspect, makePlan, UnsafeSourcePath } from './mutate.ts';
import { NightRun, localDate } from './night.ts';
import { Sonar } from './sonar.ts';
import { runOne } from './workflow.ts';

function describe(root: string, issue: Issue) {
  try { return inspect(root, issue); }
  catch (error) {
    const reason = error instanceof UnsafeSourcePath ? error.message
      : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Source file not found' : undefined;
    if (reason) return { name: '—', mutants: [], reason, source: '' };
    throw error;
  }
}

function list(root: string, issues: Issue[], clean: Clean): void {
  console.table(issues.map(issue => {
    const info = describe(root, issue);
    return { key: clean(issue.key), rule: clean(issue.rule), file: clean(issue.file), line: issue.line ?? '—',
      function: clean(info.name), mutants: info.mutants.length, v1: clean(info.reason ?? 'yes') };
  }));
}

async function select(key: string, ledger: Ledger, night: NightRun, sonar: Sonar, emit: Emit): Promise<Item | undefined> {
  const { root, sha } = await night.checkout('item');
  const issue = (await sonar.issues(night.branch)).find(row => row.key === key);
  if (!issue) throw new Error('Issue key is not open on the saved night branch; run npm run issues');
  const info = describe(root, issue);
  const id = itemId(issue.rule, issue.file, info.name === '—' ? `issue:${key}` : info.name);
  const existing = ledger.item(id);
  if (existing) {
    emit('already recorded', { item: id, detail: existing.status });
    return terminal(existing.status) ? undefined : existing;
  }
  if (info.reason) {
    ledger.save({ id, issueKey: key, status: 'skipped', step: 'close', reworks: 0, reason: info.reason });
    ledger.event(id, 'skip', { reason: info.reason });
    emit('skipped', { item: id, detail: info.reason });
    return;
  }
  const plan = makePlan(issue, info);
  const item: Item = { id: plan.itemId, issueKey: key, status: 'queued', step: 'prepare', reworks: 0, base: sha, plan };
  ledger.save(item);
  ledger.event(id, 'handoff', { plan });
  emit('handoff', { item: id, plan });
  return item;
}

async function main(argv: string[], clean: Clean): Promise<void> {
  const [name, argument, extra] = argv;
  if (extra || (name === 'issues' ? argument !== undefined && argument !== '--new' : name !== 'item' || !argument)) {
    throw new Error('Usage: npm run issues [-- --new] | npm run item -- <issueKey>');
  }
  const home = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  const config = readConfig(home);
  const folder = join(home, '.alibi');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const ledgerPath = join(folder, 'ledger.sqlite');
  const release = claimLock(ledgerPath, join(folder, 'run.lock'));
  try {
    checkTestLock(join(folder, 'test.lock'));
    const ledger = new Ledger(ledgerPath, clean);
    try {
      ledger.bind(config.target, config.project, config.database);
      await execute(name, argument, config, ledger, folder, clean);
    } finally { ledger.close(); }
  } finally { release(); }
}

async function execute(name: string, argument: string | undefined, config: ReturnType<typeof readConfig>,
  ledger: Ledger, folder: string, clean: Clean): Promise<void> {
  const { date } = ledger.night(localDate(), name === 'issues' && argument === '--new');
  const emit = createLog(config.home, date, clean);
  const known = name === 'item' ? ledger.byIssue(argument!) : undefined;
  if (known && terminal(known.status)) {
    emit('already terminal', { item: known.id, detail: known.status });
    return;
  }
  const github = new GitHub(config.target);
  const trees = new Trees(config);
  const checks = new Checks(config);
  const sonar = new Sonar(config);
  const lcov = (id: string) => join(folder, `${id}.lcov`);
  const night = new NightRun(date, { ledger, trees, checks, sonar, emit, lcov: join(folder, 'night.lcov') });
  try {
    if (name === 'issues') {
      const { root } = await night.checkout('list');
      list(root, await sonar.issues(night.branch), clean);
      return;
    }
    const item = known ?? await select(argument!, ledger, night, sonar, emit);
    if (!item) return;
    if (known || item.step !== 'prepare') emit('resume', { item: item.id, step: item.step, reworks: item.reworks });
    const ops = operations({ trees, checks, sonar, github, night: night.branch, lcov, clean, refresh: key => night.refresh(key) });
    await runOne(join(folder, 'omega.sqlite'), new Machine(ledger, ops, item, night.branch, emit));
  } catch (error) {
    emit('run-error', { detail: message(error) });
    throw error;
  }
}

const clean = (text: string) => redact(text, [process.env.SONAR_TOKEN ?? '', process.env.TEST_DATABASE_URL ?? '',
  process.env.GH_TOKEN ?? '', process.env.GITHUB_TOKEN ?? '']);
main(process.argv.slice(2), clean).catch(error => {
  console.error(clean(message(error)));
  process.exitCode = 1;
});
