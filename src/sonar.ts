import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { childEnv } from './config.ts';
import type { Config } from './config.ts';
import { cleanHead, git } from './git.ts';
import { issueSchema } from './model.ts';
import type { Issue, PR } from './model.ts';
import { command } from './process.ts';
import { Halt } from './service.ts';

const host = 'https://sonarcloud.io';
const taskSchema = z.object({ task: z.object({ status: z.string(), analysisId: z.string().min(1).optional(),
  pullRequest: z.coerce.string().optional(), componentKey: z.string() }) });
const conditionSchema = z.object({ status: z.string(), metricKey: z.string(), comparator: z.string().optional(),
  actualValue: z.string().optional(), errorThreshold: z.string().optional() });
const gateSchema = z.object({ projectStatus: z.object({ status: z.string(), conditions: z.array(conditionSchema).default([]) }) });
const branchSchema = z.object({ branches: z.array(z.object({ name: z.string(), type: z.string() })) });
const rawIssue = z.object({ key: z.string(), rule: z.string().optional(), component: z.string().optional(),
  line: z.number().int().positive().nullable().optional(), message: z.string().optional(), status: z.string().optional(),
  textRange: z.object({ startLine: z.number().int().positive(), startOffset: z.number().int().nonnegative() }).optional() });
const issuesSchema = z.object({ issues: z.array(rawIssue), paging: z.object({ total: z.number().int().nonnegative() }) });
export type Gate = { sha: string; analysisId: string } & ({ ok: true } | { ok: false; detail: string; coverageOnly?: boolean });
type ScannerGate = 'passed' | 'failed' | 'unknown';

export function gateDecision(status: string, scanner: ScannerGate): boolean {
  if (status === 'OK' && scanner === 'passed') return true;
  if (status === 'ERROR' && scanner === 'failed') return false;
  throw new Error(`No confirmed quality gate verdict: API ${status}; scanner ${scanner}`);
}

export function gateEvidence(conditions: z.infer<typeof conditionSchema>[], issues: Issue[]): string {
  const failed = conditions.filter(condition => condition.status === 'ERROR').map(condition =>
    `${condition.metricKey}: ${condition.actualValue ?? '—'} (${condition.comparator ?? 'threshold'} ${condition.errorThreshold ?? '—'})`);
  return ['Exact analysis gate: ERROR', `Failed conditions: ${failed.join('; ') || 'none returned'}`,
    `New open PR issues (${issues.length}):`, ...issues.map(issue => `${issue.rule} ${issue.file}:${issue.line ?? '—'} — ${issue.message}`)].join('\n');
}

export function coverageOnly(conditions: z.infer<typeof conditionSchema>[]): boolean {
  const failures = conditions.filter(condition => condition.status === 'ERROR');
  return failures.length === 1 && failures[0].metricKey === 'new_coverage';
}

export function uncoveredChanges(root: string, file: string, diff: string, lcov: string): number[] {
  const ranges = [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, start, count]) => [Number(start), Number(count ?? 1)]);
  const missed = new Set<number>();
  let matches = false;
  for (const record of lcov.split(/\r?\n/)) {
    if (record.startsWith('SF:')) matches = resolve(root, record.slice(3)) === resolve(root, file);
    if (record === 'end_of_record') matches = false;
    if (!matches) continue;
    const line = /^DA:(\d+),0(?:,|$)/.exec(record) ?? /^BRDA:(\d+),\d+,\d+,(?:0|-)$/.exec(record);
    if (line) {
      const n = Number(line[1]);
      if (ranges.some(([start, count]) => n >= start && n < start + count)) missed.add(n);
    }
  }
  return [...missed].sort((a, b) => a - b);
}

export function scanRefArgs(ref: string, pr?: PR): string[] {
  return pr ? [`pullrequest.key=${pr.number}`, `pullrequest.branch=${pr.headRefName}`, `pullrequest.base=${pr.baseRefName}`,
    'qualitygate.wait=true', 'qualitygate.timeout=120'] : [`branch.name=${ref}`];
}

export class Sonar {
  readonly config: Config;
  constructor(config: Config) { this.config = config; }
  private async api(path: string, parameters: Record<string, string>, timeout = 30_000): Promise<unknown> {
    const url = new URL(path, host);
    url.search = new URLSearchParams(parameters).toString();
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.config.token}` },
      redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    return response.json();
  }
  async health(): Promise<boolean> {
    return z.object({ valid: z.boolean() }).parse(await this.api('/api/authentication/validate', {}, 10_000)).valid;
  }
  private async completed(id: string, pr?: PR): Promise<string> {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const raw = await this.api('/api/ce/task', { id }, Math.min(30_000, Math.max(1, deadline - Date.now())));
      const { task } = taskSchema.parse(raw);
      if (task.componentKey !== this.config.project) throw new Error('Sonar compute task has the wrong project');
      if (task.status === 'SUCCESS') {
        if (pr && task.pullRequest !== String(pr.number)) throw new Error('Sonar compute task has the wrong PR');
        if (task.analysisId) return task.analysisId;
        throw new Error('Sonar compute task has no analysis ID');
      }
      if (!['PENDING', 'IN_PROGRESS'].includes(task.status)) throw new Error(`Sonar compute task: ${task.status}`);
      await delay(2_000);
    }
    throw new Error('Sonar compute task timed out');
  }
  private async scan(root: string, sha: string, lcov: string | undefined, ref: string, pr?: PR) {
    if (cleanHead(root) !== sha) throw new Error('Scanned checkout HEAD does not match expected commit');
    const work = mkdtempSync(join(this.config.home, '.alibi', 'scan-'));
    try {
      const props = [ `host.url=${host}`, `organization=${this.config.organization}`, `projectKey=${this.config.project}`,
        'sources=src', 'tests=tests', `working.directory=${work}`, `scm.revision=${sha}`,
        ...(lcov ? [`javascript.lcov.reportPaths=${lcov}`] : []),
        ...scanRefArgs(ref, pr),
      ];
      const executable = join(this.config.home, 'node_modules', '.bin', 'sonar-scanner-npm');
      const result = command(executable, props.map(prop => `-Dsonar.${prop}`), root,
        { ...childEnv(), SONAR_TOKEN: this.config.token, SONAR_USER_HOME: join(this.config.home, '.alibi', 'sonar-cache') }, 240_000);
      if (result.timedOut) throw new Error('Sonar scanner timed out');
      if (!pr && result.code !== 0) throw new Error(`Night branch scanner failed (exit ${result.code})`);
      const report = readFileSync(join(work, 'report-task.txt'), 'utf8');
      const id = /^ceTaskId=([\w-]+)\s*$/m.exec(report)?.[1];
      if (!id) throw new Error('Missing Sonar compute task ID');
      const analysisId = await this.completed(id, pr);
      if (cleanHead(root) !== sha) throw new Error('Checkout changed during scan');
      const output = `${result.stdout}\n${result.stderr}`;
      const statuses = [...output.matchAll(/QUALITY GATE STATUS:\s*(PASSED|FAILED|NOT COMPUTED)\b/g)].map(match => match[1]);
      let scanner: ScannerGate = 'unknown';
      if (statuses.length && statuses.every(status => status === 'PASSED') && result.code === 0) scanner = 'passed';
      else if (statuses.length && statuses.every(status => status === 'FAILED') && result.code !== null && result.code !== 0) scanner = 'failed';
      return { analysisId, scanner };
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  async branch(root: string, sha: string, name: string, lcov?: string): Promise<void> {
    await this.scan(root, sha, lcov, name);
    const { branches } = branchSchema.parse(await this.api('/api/project_branches/list', { project: this.config.project }));
    const type = branches.find(branch => branch.name === name)?.type;
    if (!type) throw new Error(`${name} has no SonarQube branch analysis yet`);
    if (type !== 'LONG') throw new Halt(`${name} is not a LONG SonarQube branch`);
  }
  async gate(root: string, sha: string, pr: PR, lcov: string, change?: { base: string; file: string }): Promise<Gate> {
    if (pr.headRefOid !== sha) throw new Error('PR head does not match scan commit');
    if (!/^SF:.+/m.test(readFileSync(lcov, 'utf8'))) throw new Error('Missing LCOV records for verified fix');
    const scan = await this.scan(root, sha, lcov, pr.headRefName, pr);
    const { projectStatus } = gateSchema.parse(await this.api('/api/qualitygates/project_status', { analysisId: scan.analysisId }));
    const analysis = { sha, analysisId: scan.analysisId };
    if (gateDecision(projectStatus.status, scan.scanner)) return { ...analysis, ok: true };
    const issues = await this.openIssues({ pullRequest: String(pr.number) });
    const onlyCoverage = coverageOnly(projectStatus.conditions);
    let lines = '';
    if (onlyCoverage && change) {
      const diff = git(root, '--literal-pathspecs', 'diff', '--unified=0', '--no-ext-diff', change.base, sha, '--', change.file);
      const missed = uncoveredChanges(root, change.file, diff, readFileSync(lcov, 'utf8'));
      lines = `\nUncovered changed lines or branches in the rejected fix (${change.file}): ${missed.join(', ') || 'no matching LCOV records'}. Exercise the corresponding behavior against the old code.`;
      if (missed.length) {
        const source = readFileSync(resolve(root, change.file), 'utf8').split(/\r?\n/);
        lines += '\n' + missed.slice(0, 8).map(line => `${line}: ${source[line - 1]?.trim().slice(0, 120) ?? ''}`).join('\n');
      }
    }
    const detail = gateEvidence(projectStatus.conditions, issues).replace('\nNew open PR issues', `${lines}\nNew open PR issues`);
    return { ...analysis, ok: false, coverageOnly: onlyCoverage, detail };
  }
  issues(branch: string): Promise<Issue[]> { return this.openIssues({ branch }); }
  private async openIssues(ref: { branch: string } | { pullRequest: string }): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (let page = 1; page <= 20; page++) {
      const response = issuesSchema.parse(await this.api('/api/issues/search', {
        componentKeys: this.config.project, ...ref, resolved: 'false', p: String(page), ps: '500',
      }));
      for (const issue of response.issues) {
        const prefix = `${this.config.project}:`;
        issues.push(issueSchema.parse({ ...issue, file: issue.component?.startsWith(prefix) ? issue.component.slice(prefix.length) : '—',
          line: issue.textRange?.startLine ?? issue.line ?? null, column: issue.textRange?.startOffset }));
      }
      if (issues.length >= response.paging.total) return issues;
      if (!response.issues.length) break;
    }
    throw new Error('SonarQube did not return all open issues within its search limit');
  }
  async closed(branch: string, key: string): Promise<boolean> {
    const response = issuesSchema.parse(await this.api('/api/issues/search', { componentKeys: this.config.project, branch, issues: key }));
    return response.issues.some(issue => issue.key === key && ['CLOSED', 'FIXED', 'RESOLVED'].includes(issue.status ?? ''));
  }
}
