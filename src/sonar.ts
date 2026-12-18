import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { childEnv } from './config.ts';
import type { Config } from './config.ts';
import { cleanHead } from './git.ts';
import { issueSchema } from './model.ts';
import type { Issue, PR } from './model.ts';
import { command } from './process.ts';

const host = 'https://sonarcloud.io';
const taskSchema = z.object({ task: z.object({ status: z.string(), analysisId: z.string().min(1).optional(),
  pullRequest: z.coerce.string().optional(), componentKey: z.string() }) });
const gateSchema = z.object({ projectStatus: z.object({ status: z.string() }) });
const branchSchema = z.object({ branches: z.array(z.object({ name: z.string(), type: z.string() })) });
const rawIssue = z.object({ key: z.string(), rule: z.string().optional(), component: z.string().optional(),
  line: z.number().int().positive().nullable().optional(), message: z.string().optional(), status: z.string().optional() });
const issuesSchema = z.object({ issues: z.array(rawIssue), paging: z.object({ total: z.number().int().nonnegative() }) });
export type Gate = { ok: true; sha: string; analysisId: string } | { ok: false; detail: string };

export function gateResult(status: string, sha: string, analysisId: string, scannerPassed: boolean): Gate {
  return status === 'OK' && scannerPassed ? { ok: true, sha, analysisId }
    : { ok: false, detail: `Exact analysis gate: ${status}; scanner ${scannerPassed ? 'passed' : 'did not pass'}` };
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
      const scanner = join(this.config.home, 'node_modules', '.bin', 'sonar-scanner-npm');
      const result = command(scanner, props.map(prop => `-Dsonar.${prop}`), root,
        { ...childEnv(), SONAR_TOKEN: this.config.token, SONAR_USER_HOME: join(this.config.home, '.alibi', 'sonar-cache') }, 240_000);
      if (result.timedOut) throw new Error('Sonar scanner timed out');
      if (!pr && result.code !== 0) throw new Error(`Night branch scanner failed (exit ${result.code})`);
      const report = readFileSync(join(work, 'report-task.txt'), 'utf8');
      const id = /^ceTaskId=([\w-]+)\s*$/m.exec(report)?.[1];
      if (!id) throw new Error('Missing Sonar compute task ID');
      const analysisId = await this.completed(id, pr);
      if (cleanHead(root) !== sha) throw new Error('Checkout changed during scan');
      const output = `${result.stdout}\n${result.stderr}`;
      return { analysisId, scannerPassed: result.code === 0 && /QUALITY GATE STATUS:\s*PASSED\b/.test(output) &&
        !/QUALITY GATE STATUS:\s*(?:FAILED|NOT COMPUTED)\b/.test(output) };
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  async branch(root: string, sha: string, name: string, lcov?: string): Promise<void> {
    await this.scan(root, sha, lcov, name);
    const { branches } = branchSchema.parse(await this.api('/api/project_branches/list', { project: this.config.project }));
    if (branches.find(branch => branch.name === name)?.type !== 'LONG') throw new Error(`${name} is not a LONG SonarQube branch`);
  }
  async gate(root: string, sha: string, pr: PR, lcov: string): Promise<Gate> {
    if (pr.headRefOid !== sha) return { ok: false, detail: 'PR head does not match scan commit' };
    const scan = await this.scan(root, sha, lcov, pr.headRefName, pr);
    const { projectStatus } = gateSchema.parse(await this.api('/api/qualitygates/project_status', { analysisId: scan.analysisId }));
    return gateResult(projectStatus.status, sha, scan.analysisId, scan.scannerPassed);
  }
  async issues(branch: string): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (let page = 1; page <= 20; page++) {
      const response = issuesSchema.parse(await this.api('/api/issues/search', {
        componentKeys: this.config.project, branch, resolved: 'false', p: String(page), ps: '500',
      }));
      for (const issue of response.issues) {
        const prefix = `${this.config.project}:`;
        issues.push(issueSchema.parse({ ...issue, file: issue.component?.startsWith(prefix) ? issue.component.slice(prefix.length) : '—', line: issue.line ?? null }));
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
