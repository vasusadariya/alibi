import { itemId } from './model.ts';
import type { Issue, Plan } from './model.ts';
import { inspect, makePlan, UnsafeSourcePath } from './mutate.ts';
import type { Inspection } from './mutate.ts';

export type Job = { id: string; findings: Issue[]; info: Inspection; plan?: Plan };

export function describe(root: string, issue: Issue): Inspection {
  try { return inspect(root, issue); }
  catch (error) {
    let reason: string | undefined;
    if (error instanceof UnsafeSourcePath) reason = error.message;
    else if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') reason = 'Source file not found';
    if (reason) return { name: '—', mutants: [], reason, source: '' };
    throw error;
  }
}

export function groupJobs(root: string, issues: Issue[]): Job[] {
  const grouped = new Map<string, Job>();
  for (const issue of [...issues].sort((a, b) => a.key.localeCompare(b.key))) {
    const info = describe(root, issue);
    const id = itemId(issue.rule, issue.file, info.identity ?? `issue:${issue.key}`);
    const existing = grouped.get(id);
    if (existing) {
      if (!existing.findings.some(finding => finding.key === issue.key)) existing.findings.push(issue);
    } else grouped.set(id, { id, info, findings: [issue] });
  }
  return [...grouped.values()].sort((a, b) => a.id.localeCompare(b.id)).map(job => ({
    ...job, plan: job.info.reason ? undefined : makePlan(job.findings[0], job.info, job.findings),
  }));
}

export function issueKeys(item: { issueKey: string; plan?: Plan; issueKeys?: string[] }): string[] {
  return item.issueKeys ?? item.plan?.findings?.map(issue => issue.key) ?? [item.issueKey];
}

// Prefer issue keys when an earlier fix changed a function's lexical slot.
export function currentJob(jobs: Job[], id: string, keys: string[]): Job | undefined {
  const byKey = jobs.filter(job => job.findings.some(issue => keys.includes(issue.key)));
  return byKey.find(job => job.id === id) ?? byKey[0];
}
