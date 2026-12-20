import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { issueKeys } from './jobs.ts';
import type { Item, Ledger, Run } from './ledger.ts';
import { message } from './log.ts';
import type { Emit } from './log.ts';
import { itemBranch, nightBranch, terminal } from './model.ts';
import type { PR } from './model.ts';
import { switchPhase } from './night-control.ts';
import type { Review } from './pr-review.ts';
import type { Ask } from './crew.ts';
import { reporter } from './reporter.ts';
import { droppedCount, merged, rankedPRs, reviewShortlistSize, ruleHeading, typeOnly } from './report-facts.ts';

export type ReportPorts = {
  draft(branch: string, review: Review): string | undefined;
  readPR(number: number): PR;
  publish?(branch: string, review: Review): void;
  main?(): string | undefined;
  deleteBranch(branch: string, sha: string): boolean;
};

function duration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
}

const inline = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[\\<>[\]`@]/g, String.raw`\$&`);
export function localTime(at: number, previous?: number, timeZone?: string): string {
  const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone });
  const day = date.format(at);
  const clock = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short', timeZone });
  const time = clock.formatToParts(at).map(part => part.type === 'dayPeriod' ? part.value.toUpperCase() : part.value)
    .join('').replace(/\s+/g, ' ');
  return previous === undefined || date.format(previous) !== day ? `${day}, ${time}` : time;
}

function fixes(items: Item[]): string[] {
  const groups = new Map<string, { heading: string; rows: string[] }>();
  const types: string[] = [];
  for (const item of merged(items)) {
    const keys = issueKeys(item);
    const unconfirmed = keys.filter(key => (item.closures?.[key] ?? item.issueClosed) !== true);
    const file = item.plan?.file;
    const fn = item.plan?.functionName;
    const name = inline(file ? `${file}${!fn || fn === '<anonymous>' || fn === file ? '' : ` — ${fn}`}` : basename(item.id));
    const kind = item.plan?.rule ?? 'Other fixes';
    const typeProof = item.fixChecks?.find(check => check.name === 'emitted JavaScript' && check.ok);
    const proof = typeProof ? `${typeProof.detail}; typecheck, suite and exact gate passed`
      : item.witnessChecks?.find(check => check.name === 'mutants')?.detail.replace(/^(\d+ of \d+) caught.*$/, 'The tests caught $1 deliberate breaks') ?? 'Witness result not recorded';
    const pr = item.prUrl ? ` — [PR #${item.pr}](${item.prUrl})` : '';
    const closure = unconfirmed.length ? `; closure unconfirmed: ${unconfirmed.map(inline).join(', ')}` : '';
    const row = `- ${name}${item.retryOf ? ' [second pass]' : ''} (${keys.map(inline).join(', ')})${pr} — ${inline(proof)}${closure}`;
    if (typeOnly(item)) types.push(row);
    else {
      const group = groups.get(kind) ?? { heading: ruleHeading(item), rows: [] };
      group.rows.push(row);
      groups.set(kind, group);
    }
  }
  return [...[...groups.values()].sort((a, b) => a.heading.localeCompare(b.heading))
    .flatMap(({ heading, rows }) => [`### ${inline(heading)}`, ...rows, '']),
  ...(types.length ? [`### Type-only fixes (${types.length})`, ...types, ''] : [])];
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

function tirionModels(ledger: Ledger, date: string): string {
  const model = z.object({ receipt: z.object({ effective_model: z.string() }) });
  const used = ledger.events(date, 'Tirion result').flatMap(event => {
    const parsed = model.safeParse(event);
    return parsed.success ? [parsed.data.receipt.effective_model] : [];
  });
  return [...new Set(used)].join(', ') || 'not recorded';
}

function requests(ledger: Ledger, date: string): number {
  const counted = z.object({ requests: z.number().nonnegative() });
  return ledger.events(date, 'Tirion result').reduce<number>((sum, event) => {
    const parsed = counted.safeParse(event);
    return parsed.success ? sum + parsed.data.requests : sum;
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
  const reasons = new Map<string, string[]>();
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
      const group = dropKind(reason);
      const rows = reasons.get(group) ?? [];
      rows.push(`- **${label}${item.retryOf ? ' (second pass)' : ''}:** ${item.plan ? `${inline(item.plan.file)} — ` : ''}${issueKeys(item).map(inline).join(', ')} — ${inline(reason)}`);
      reasons.set(group, rows);
    } else if (item.status === 'skipped') {
      const reason = item.reason ?? 'No reason recorded';
      const keys = skipped.get(reason) ?? new Set<string>();
      for (const key of issueKeys(item)) keys.add(key);
      skipped.set(reason, keys);
    }
  }
  for (const [reason, rows] of [...reasons].sort(([a], [b]) => a.localeCompare(b))) {
    jobs.push(`### ${inline(reason)}`, `Next: ${nextStep(reason)}`, '', ...rows, '');
  }
  if (unstarted) jobs.push(`- **Never started:** ${unstarted} ${unstarted === 1 ? 'job' : 'jobs'}`);
  const skips = [...skipped].sort(([a], [b]) => a.localeCompare(b)).map(([reason, keys]) => {
    const unit = keys.size === 1 ? 'issue' : 'issues';
    return `- ${inline(reason)} — ${keys.size} ${unit}`;
  });
  return { jobs, skips };
}

function hasCaughtCount(reason: string): boolean {
  const text = reason.toLowerCase();
  const digitStart = (end: number) => {
    let at = end;
    while (at > 0 && text.charCodeAt(at - 1) >= 48 && text.charCodeAt(at - 1) <= 57) at--;
    return at;
  };
  for (let end = text.indexOf(' caught'); end !== -1; end = text.indexOf(' caught', end + 7)) {
    const total = digitStart(end);
    const separator = total - 4;
    if (total < end && separator > 0 && text.slice(separator, total) === ' of ' && digitStart(separator) < separator) return true;
  }
  return false;
}

export function dropKind(reason: string): string {
  if (/\b(?:typecheck|compiler)\b/i.test(reason)) return 'Typecheck failed';
  if (/\b(?:witness|mutants?|tests?)\b/i.test(reason) || hasCaughtCount(reason)) return 'Behavior proof did not pass';
  if (/\b(?:gate|sonar)\b/i.test(reason)) return 'Quality gate failed';
  if (/\b(?:outage|unavailable|blocked|timed out)\b/i.test(reason)) return 'Service unavailable';
  if (/\b(?:diff|changed lines)\b/i.test(reason)) return 'Diff did not meet the edit rules';
  if (/permission refused/i.test(reason)) return 'Tirion permission refused';
  return reason;
}

function nextStep(reason: string): string {
  if (reason === 'Typecheck failed') return 'Check which file the compiler names before retrying.';
  if (reason === 'Behavior proof did not pass') return 'Read the failed check before revising the witness or fix.';
  if (reason === 'Quality gate failed') return 'Review the exact analysis and its failing conditions before retrying.';
  if (reason === 'Service unavailable') return 'Confirm service health before retrying.';
  if (reason === 'Diff did not meet the edit rules') return 'Narrow the edit to the allowed file and size.';
  if (reason === 'Tirion permission refused') return 'Retry with file-editing tools only; do not widen permissions.';
  return 'Read the recorded job evidence and decide whether to retry.';
}

const orNone = (rows: string[]) => rows.length ? rows : ['None.'];
const section = (title: string, rows: string[], collapse: boolean) => collapse
  ? ['', `<details><summary>${title}</summary>`, '', ...orNone(rows), '', '</details>'] : ['', `## ${title}`, ...orNone(rows)];

export function stopSummary(reason: string): string {
  const first = reason.split(/[:\r\n]/, 1)[0];
  let end = first.length;
  while (end > 0 && '.!?'.includes(first[end - 1])) end--;
  return first.slice(0, end);
}

function fallbackSummary(run: Run, count: number): string[] {
  const summary = [count ? 'Verified fixes landed on the night branch.' : 'No fixes landed overnight.'];
  const endedDuringOutage = /^Night window ended during outage\b/i.test(run.stop ?? '');
  if (endedDuringOutage) summary.push('The night window ended during a service outage.');
  else {
    if (run.stop && !/^(?:Night window ended|Older night window expired|Window ended|Deadline)$/i.test(run.stop)) {
      const stop = stopSummary(run.stop);
      summary.push(`Stop reason: ${stop}.`);
    }
    if (run.outage || run.retries || run.time.outage) {
      summary.push(run.outage ? 'A service outage was still outstanding when the report was written.' : 'A service outage interrupted the run.');
    }
  }
  if (run.crashes) summary.push(`The worker crashed ${run.crashes} ${run.crashes === 1 ? 'time' : 'times'}.`);
  if (summary.length === 1) summary.push(count ? 'Review the evidence before accepting the changes.' : 'Check the recorded outcomes before taking another pass.');
  return summary;
}

export function reportOpening(run: Run, items: Item[]): string[] {
  const landed = merged(items);
  const answer = run.reporter?.answer;
  const dropped = droppedCount(items);
  const headline = answer?.headline ?? `${landed.length} ${landed.length === 1 ? 'fix' : 'fixes'} ready for review, ${dropped} dropped`;
  const draft = run.draft ? `[Review the draft](${run.draft})` : inline(run.draftNote ?? 'Draft PR not yet reconciled');
  const summary = answer?.summary ?? fallbackSummary(run, landed.length);
  const shortlist = rankedPRs(items).slice(0, reviewShortlistSize);
  const priorities = answer?.priorities.flatMap(({ pr, why }) => {
    const entry = shortlist.find(candidate => candidate.pr === pr);
    return entry ? [{ ...entry, note: why }] : [];
  });
  const review = priorities ?? shortlist.slice(0, 3).map(entry => ({ ...entry, note: undefined }));
  return [`# ${inline(headline)}`, '',
    `**Merged:** ${landed.length} · **Dropped:** ${dropped} · **Open issues:** ${run.before ?? 'unknown'} before / ${run.after ?? 'unknown'} after${run.mainUnchanged === true ? ' · main was not changed' : ''}`,
    '', `**Needs you:** ${draft}`, '', summary.map(inline).join(' '), '', '### Review first',
    ...orNone(review.map(({ pr, url, why, note }) => `- [PR #${pr}](${url}) — ${inline(why)}.${note ? ` ${inline(note)}` : ''}`))];
}

function batteryWarnings(run: Run, ledger: Ledger, timeZone?: string): string[] {
  let previous = run.start;
  return ledger.events(run.date, 'battery warning').flatMap(event => {
    const warning = z.object({ at: z.string(), detail: z.string() }).safeParse(event);
    if (!warning.success) return [];
    const at = Date.parse(warning.data.at);
    if (!Number.isFinite(at)) return [];
    const label = localTime(at, previous, timeZone);
    previous = at;
    return [`- Power warning (${label}): ${inline(warning.data.detail)}`];
  });
}

export function renderReport(run: Run, ledger: Ledger, timeZone?: string): string {
  const items = ledger.items(run.date);
  const changes = fixes(items);
  const { jobs, skips } = otherOutcomes(items);
  const warnings = batteryWarnings(run, ledger, timeZone);
  const battery = run.batteryMs === undefined && run.batterySince === undefined ? 'not recorded'
    : duration((run.batteryMs ?? 0) + (run.batterySince === undefined ? 0 : (run.end ?? run.since) - run.batterySince));
  return [...reportOpening(run, items),
    ...section('Fixes by kind', changes, merged(items).length > 6),
    ...section('Dropped, blocked or carried over', jobs, jobs.length > 12),
    ...section('Skipped issues', skips, skips.length > 6),
    '', '## Timeline',
    `- ${run.date} · Stop: ${inline(run.stop ?? 'Unknown')}`,
    ...(run.outage ? [`- Outstanding outage: ${inline(run.outage.detail)}`] : []),
    ...((run.plannerModel || run.plannerFallback) ? [`- Planner order: ${run.plannerModel && run.plannerFallback ? 'mixed' : run.plannerModel ? 'model ratings' : 'fallback'} (${run.plannerModel ?? 0} model, ${run.plannerFallback ?? 0} fallback)`] : []),
    `- Start: ${localTime(run.start, undefined, timeZone)}; end: ${localTime(run.end ?? run.since, run.start, timeZone)}`,
    `- Total: ${duration((run.end ?? run.since) - run.start)}; working: ${duration(run.time.working)}; idle: ${duration(run.time.idle)}; outage wait: ${duration(run.time.outage)}; paused: ${duration(run.time.paused)}; machine asleep or suspended: ${duration(run.suspended ?? 0)}`,
    `- Jobs started: ${run.jobs}; merged: ${merged(items).length}; Tirion launches: ${run.edits}; recorded Tirion tokens: ${tokens(ledger, run.date)}; Tirion model: ${inline(tirionModels(ledger, run.date))}; recorded model requests: ${requests(ledger, run.date) || 'none'}`,
    ...(run.paceMs ? [`- Jobs were spaced at least ${run.paceMs / 60_000} minutes apart`] : []),
    `- Battery time: ${battery}; Crashes: ${run.crashes}; recoveries: ${run.resumes}; outage waits: ${run.retries}`,
    ...(warnings.length ? section('Power warnings', warnings, true) : []),
    '', '## Check it yourself',
    `- Read the exact SonarQube analysis and proof in each job PR, or inspect the ledger and \`runs/${run.date}/run.jsonl\`.`,
    `- Preview from the ledger: \`npm run report -- ${run.date}\`.`,
    `- Opening prose: ${run.reporter?.origin === 'model' ? 'Reporter model' : 'fixed fallback'}.`, '',
  ].join('\n');
}

function writeReport(home: string, run: Run, ledger: Ledger): void {
  const folder = join(home, 'runs', run.date);
  mkdirSync(folder, { recursive: true });
  const temp = join(folder, 'report.md.tmp');
  const path = join(folder, 'report.md');
  const body = ledger.clean(renderReport(run, ledger));
  try { if (readFileSync(path, 'utf8') === body) return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  writeFileSync(temp, body, { mode: 0o600 });
  renameSync(temp, path);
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

export function finishNight(home: string, ledger: Ledger, run: Run, ports: ReportPorts, emit: Emit, now: number, defer = false): void {
  ledger.eventDate = run.date;
  if (run.end === undefined) {
    switchPhase(run, 'paused', now);
    run.end = now;
    ledger.saveRun(run);
  }
  if (defer && run.draftPrepared) return;
  if (run.mainBefore && ports.main && run.mainUnchanged === undefined) {
    try { run.mainUnchanged = run.mainBefore === ports.main(); }
    catch { /* No end snapshot: omit the claim. */ }
  }
  writeReport(home, run, ledger);
  carryOver(ledger, run, ports, emit);
  run.active = undefined;
  run.queue = [];
  ledger.saveRun(run);
  writeReport(home, run, ledger);
  updateDraft(home, ledger, run, ports, emit, defer);
}

function nightReview(ledger: Ledger, run: Run): Review {
  const changes = fixes(ledger.items(run.date));
  return { title: `Alibi night ${run.date}`,
    body: ledger.clean([...reportOpening(run, ledger.items(run.date)), ...section('Fixes by kind', changes, changes.length > 12), ''].join('\n')) };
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
  const draftLine = `**Draft PR:** [Review the draft](${run.draft})\n`;
  const addition = `${draftLine}**Finished:** ${localTime(Date.parse(run.finishedAt!))}\n`;
  if (!report.includes(`${draftLine}**Finished:** `)) {
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${report}${report.endsWith('\n') ? '' : '\n'}\n${addition}`, { mode: 0o600 });
    renameSync(temp, path);
  }
  return run.draft;
}

function updateDraft(home: string, ledger: Ledger, run: Run, ports: ReportPorts, emit: Emit, defer: boolean): void {
  ledger.event(null, 'intent', { name: 'open or update night draft', branch: nightBranch(run.date) });
  try {
    run.draft = ports.draft(nightBranch(run.date), nightReview(ledger, run));
    run.draftNote = run.draft ? undefined : 'No diff from main for a draft PR';
  } catch (error) { run.draftNote = ledger.clean(`Draft PR unavailable: ${message(error)}`); }
  ledger.event(null, 'effect result', { name: 'open or update night draft', url: run.draft, detail: run.draftNote });
  emit('night report', { url: run.draft, detail: run.draftNote });
  writeReport(home, run, ledger);
  if (defer) run.draftPrepared = true;
  else run.finalized = true;
  ledger.saveRun(run);
}

export async function finishWithReporter(home: string, ledger: Ledger, run: Run, ports: ReportPorts,
  emit: Emit, now: number, ask: Ask): Promise<void> {
  if (run.finalized) return;
  const branch = nightBranch(run.date);
  const event: Emit = (name, data) => { ledger.event(null, name, data); emit(name, data); };
  finishNight(home, ledger, run, ports, emit, now, true);
  if (run.draft && !run.reporter && ports.publish) {
    try {
      // Complete the fixed-text draft (including its own link) before any model call.
      ports.publish(branch, nightReview(ledger, run));
      run.reporter = await reporter(run, ledger.items(run.date), ask, ledger.clean, event);
    } catch (error) {
      event('reporter fallback', { agent: 'reporter', detail: ledger.clean(message(error)) });
      run.reporter = { origin: 'fallback' };
    }
  }
  if (!run.reporter) run.reporter = { origin: 'fallback' };
  ledger.saveRun(run);
  event('handoff', { agent: 'reporter', ...run.reporter });
  if (run.reporter.answer) {
    writeReport(home, run, ledger);
    if (!run.reporterPublished && ports.publish) {
      try {
        ports.publish(branch, nightReview(ledger, run));
        run.reporterPublished = true;
        ledger.saveRun(run);
      } catch (error) { event('reporter publish unavailable', { detail: ledger.clean(message(error)) }); }
    }
  }
  run.finalized = true;
  ledger.saveRun(run);
}

export function preview(home: string, date: string, ledger: Ledger): string {
  nightBranch(date); // Validate before resolving any path.
  const run = ledger.run(date);
  if (!run || !run.finalized) throw new Error(`No finished run ${date} in ${join(home, '.alibi', 'ledger.sqlite')}`);
  return ledger.clean(renderReport({ ...run, reporter: undefined }, ledger));
}
