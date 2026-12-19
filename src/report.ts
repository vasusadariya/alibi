import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { issueKeys } from './jobs.ts';
import type { Item, Ledger, Run } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { itemBranch, nightBranch, terminal } from './model.ts';
import type { PR } from './model.ts';
import { switchPhase } from './night-control.ts';
import type { Review } from './pr-review.ts';

export type ReportPorts = {
  draft(branch: string, review: Review): string | undefined;
  readPR(number: number): PR;
  deleteBranch(branch: string, sha: string): boolean;
};

function duration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
}

const inline = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[\\<>[\]`@]/g, String.raw`\$&`);
const merged = (items: Item[]) => items.filter(item => item.status === 'merged');

function fixes(items: Item[]): string[] {
  return merged(items).map(item => {
    const keys = issueKeys(item);
    const unconfirmed = keys.filter(key => (item.closures?.[key] ?? item.issueClosed) !== true);
    const name = inline(`${item.plan?.rule ?? 'Job'}: ${item.plan?.functionName ?? item.id}`);
    const typeProof = item.fixChecks?.find(check => check.name === 'emitted JavaScript' && check.ok);
    const proof = typeProof ? `${typeProof.detail}; typecheck, suite and exact gate passed`
      : item.witnessChecks?.find(check => check.name === 'mutants')?.detail ?? 'Witness result not recorded';
    const pr = item.prUrl ? ` — [PR #${item.pr}](${item.prUrl})` : '';
    const closure = unconfirmed.length ? `; closure unconfirmed: ${unconfirmed.map(inline).join(', ')}` : '';
    return `- ${name}${item.retryOf ? ' [second pass]' : ''} (${keys.map(inline).join(', ')})${pr} — ${inline(proof)}${closure}`;
  });
}

function tokens(ledger: Ledger, date: string): number {
  const usage = z.object({ receipt: z.object({ usage: z.object({ turn: z.object({
    input_tokens: z.number().nonnegative(), output_tokens: z.number().nonnegative(),
  }) }) }) });
  return ledger.events(date, 'Tirion result').reduce<number>((sum, event) => {
    const parsed = usage.safeParse(event);
    return parsed.success ? sum + parsed.data.receipt.usage.turn.input_tokens + parsed.data.receipt.usage.turn.output_tokens : sum;
  }, 0);
}

function carriedOver(item: Item): boolean {
  if (item.status !== 'skipped') return false;
  if (item.disposition !== undefined) return item.disposition === 'carried over';
  // Older ledgers recorded this disposition only in the reason.
  return item.reason?.startsWith('carried over at ') ?? false;
}

function otherOutcomes(items: Item[]): { jobs: string[]; skips: string[] } {
  const jobs: string[] = [];
  const skipped = new Map<string, Set<string>>();
  let unstarted = 0;
  for (const item of items) {
    if (item.status === 'queued' || (carriedOver(item) && !item.base && (item.reason?.startsWith('carried over at prepare:')))) { unstarted++; continue; }
    if (item.status === 'dropped' || carriedOver(item)) {
      let label = 'Dropped';
      if (item.status === 'skipped') label = 'Carried over';
      else if (item.disposition === 'blocked') label = 'Blocked';
      let reason = (item.reason ?? 'No reason recorded').split(/\r?\n/, 1)[0].trim();
      if (reason.length > 110) reason = `${reason.slice(0, 107).trimEnd()}…`;
      jobs.push(`- **${label}${item.retryOf ? ' (second pass)' : ''}:** ${issueKeys(item).map(inline).join(', ')} — ${inline(reason)}`);
    } else if (item.status === 'skipped') {
      const reason = item.reason ?? 'No reason recorded';
      const keys = skipped.get(reason) ?? new Set<string>();
      for (const key of issueKeys(item)) keys.add(key);
      skipped.set(reason, keys);
    }
  }
  if (unstarted) jobs.push(`- **Never started:** ${unstarted} ${unstarted === 1 ? 'job' : 'jobs'}`);
  const skips = [...skipped].sort(([a], [b]) => a.localeCompare(b)).map(([reason, keys]) => {
    const unit = keys.size === 1 ? 'issue' : 'issues';
    return `- ${inline(reason)} — ${keys.size} ${unit}`;
  });
  return { jobs, skips };
}

const orNone = (rows: string[]) => rows.length ? rows : ['None.'];

function batteryWarnings(run: Run, ledger: Ledger): string[] {
  const warnings = ledger.events(run.date, 'battery warning').flatMap(event => {
    const warning = z.object({ at: z.string(), detail: z.string() }).safeParse(event);
    return warning.success ? [`- Power warning (${inline(warning.data.at)}): ${inline(warning.data.detail)}`] : [];
  });
  return warnings.length ? ['', '## Power warnings', ...warnings] : [];
}

export function renderReport(run: Run, ledger: Ledger): string {
  const items = ledger.items(run.date);
  const changes = fixes(items);
  const { jobs, skips } = otherOutcomes(items);
  const draft = run.draft ? `[Review the draft](${run.draft})` : inline(run.draftNote ?? 'Draft PR not yet reconciled');
  return [ `# Alibi — ${run.date}`, '', `**Stop:** ${inline(run.stop ?? 'Unknown')}`,
    `**Needs you:** ${draft}`,
    ...(run.outage ? [`**Outstanding outage:** ${inline(run.outage.detail)}`] : []),
    '', '## Merged', ...orNone(changes),
    '', '## Dropped, blocked or carried over', ...orNone(jobs),
    '', '## Skipped issues', ...orNone(skips),
    ...batteryWarnings(run, ledger),
    '', '## Run totals',
    ...((run.plannerModel || run.plannerFallback) ? [`- Planner order: ${run.plannerModel && run.plannerFallback ? 'mixed' : run.plannerModel ? 'model ratings' : 'fallback'} (${run.plannerModel ?? 0} model, ${run.plannerFallback ?? 0} fallback)`] : []),
    `- Start: ${new Date(run.start).toISOString()}; end: ${new Date(run.end ?? run.since).toISOString()}`,
    `- Total: ${duration((run.end ?? run.since) - run.start)}; working: ${duration(run.time.working)}; idle: ${duration(run.time.idle)}; outage wait: ${duration(run.time.outage)}; paused: ${duration(run.time.paused)}; machine asleep or suspended: ${duration(run.suspended ?? 0)}`,
    `- Jobs started: ${run.jobs}; merged: ${changes.length}; Tirion launches: ${run.edits}; recorded Tirion tokens: ${tokens(ledger, run.date)}`,
    `- Open issues: ${run.before ?? 'unknown'} before / ${run.after ?? 'unknown'} at last scan`,
    `- Crashes: ${run.crashes}; resumes: ${run.resumes}; outage waits: ${run.retries}`, '',
  ].join('\n');
}

function writeReport(home: string, run: Run, ledger: Ledger): void {
  const folder = join(home, 'runs', run.date);
  mkdirSync(folder, { recursive: true });
  const temp = join(folder, 'report.md.tmp');
  writeFileSync(temp, ledger.clean(renderReport(run, ledger)), { mode: 0o600 });
  renameSync(temp, join(folder, 'report.md'));
}

function reconcile(item: Item, run: Run, ports: ReportPorts): PR | undefined {
  if (!item.mergeStarted || !item.pr || !item.plan || !item.gatedSha) return;
  const pr = ports.readPR(item.pr);
  if (pr.state === 'MERGED' && !pr.isCrossRepository && pr.number === item.pr && pr.headRefOid === item.gatedSha &&
      pr.headRefName === itemBranch(item.plan, run.date) && pr.baseRefName === nightBranch(run.date)) return pr;
}

function carryOver(ledger: Ledger, run: Run, ports: ReportPorts, emit: Emit): void {
  for (const item of ledger.items(run.date).filter(row => !terminal(row.status))) {
    let pr: PR | undefined;
    if (item.outcome !== 'merged') {
      try { pr = reconcile(item, run, ports); }
      catch (error) { emit('merge reconciliation unavailable', { item: item.id, detail: message(error) }); }
    }
    if (pr || item.outcome === 'merged') {
      ledger.save(item, { status: 'merged', outcome: 'merged', prUrl: pr?.url ?? item.prUrl });
      cleanup(ledger, item, run, ports, emit);
    } else if (item.outcome === 'dropped') ledger.save(item, { status: 'dropped' });
    else ledger.save(item, { status: 'skipped', disposition: 'carried over', reason: `carried over at ${item.step}: ${run.stop}` });
    ledger.event(item.id, 'finalize job', { status: item.status, disposition: item.disposition, reason: item.reason });
  }
}

function cleanup(ledger: Ledger, item: Item, run: Run, ports: ReportPorts, emit: Emit): void {
  if (item.branchDeleted || !item.plan || !item.gatedSha) return;
  ledger.event(item.id, 'intent', { name: 'delete merged job branch' });
  try {
    ledger.save(item, { branchDeleted: ports.deleteBranch(itemBranch(item.plan, run.date), item.gatedSha) });
    emit('branch cleanup', { item: item.id, deleted: item.branchDeleted });
  } catch (error) { emit('branch cleanup unavailable', { item: item.id, detail: message(error) }); }
}

export function finishNight(home: string, ledger: Ledger, run: Run, ports: ReportPorts, emit: Emit, now: number): void {
  ledger.eventDate = run.date;
  if (run.end === undefined) {
    switchPhase(run, 'paused', now);
    run.end = now;
    ledger.saveRun(run);
  }
  writeReport(home, run, ledger);
  carryOver(ledger, run, ports, emit);
  run.active = undefined;
  run.queue = [];
  ledger.saveRun(run);
  writeReport(home, run, ledger);
  updateDraft(home, ledger, run, ports, emit);
}

function nightReview(ledger: Ledger, run: Run): Review {
  const changes = fixes(ledger.items(run.date));
  return { title: `Alibi night ${run.date}`,
    body: ledger.clean(['Fixes merged into the night branch:', '', ...(changes.length ? changes : ['None.'])].join('\n')) };
}

export function finishOffline(home: string, ledger: Ledger, date: string, draft: ReportPorts['draft'], now: number): string {
  const branch = nightBranch(date);
  const run = ledger.run(date);
  if (!run || run.end === undefined || !run.finalized) throw new Error('Expected a finalized run in the ledger');
  if (run.draft && !run.finishedAt) return run.draft;
  if (!run.finishedAt && !run.outage && !run.draftNote?.startsWith('Draft PR unavailable:')) {
    throw new Error('Run does not have a pending draft PR');
  }
  const path = join(home, 'runs', date, 'report.md');
  const report = readFileSync(path, 'utf8');
  if (!run.draft) {
    const url = draft(branch, nightReview(ledger, run));
    if (!url) throw new Error('No diff from main for a draft PR');
    run.draft = url;
    run.finishedAt = new Date(now).toISOString();
    ledger.saveRun(run);
  }
  const addition = `**Draft PR:** [Review the draft](${run.draft})\n**Finished:** ${run.finishedAt}\n`;
  if (!report.includes(addition)) {
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${report}${report.endsWith('\n') ? '' : '\n'}\n${addition}`, { mode: 0o600 });
    renameSync(temp, path);
  }
  return run.draft;
}

function updateDraft(home: string, ledger: Ledger, run: Run, ports: ReportPorts, emit: Emit): void {
  ledger.event(null, 'intent', { name: 'open or update night draft', branch: nightBranch(run.date) });
  try {
    run.draft = ports.draft(nightBranch(run.date), nightReview(ledger, run));
    run.draftNote = run.draft ? undefined : 'No diff from main for a draft PR';
  } catch (error) { run.draftNote = ledger.clean(`Draft PR unavailable: ${message(error)}`); }
  ledger.event(null, 'effect result', { name: 'open or update night draft', url: run.draft, detail: run.draftNote });
  emit('night report', { url: run.draft, detail: run.draftNote });
  writeReport(home, run, ledger);
  run.finalized = true;
  ledger.saveRun(run);
}
