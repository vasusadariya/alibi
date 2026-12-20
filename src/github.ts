import { z } from 'zod';
import { childEnv } from './config.ts';
import { git } from './git.ts';
import { prSchema, shaSchema } from './model.ts';
import type { PR } from './model.ts';
import { checked, command } from './process.ts';
import type { Review } from './pr-review.ts';

const fields = 'number,url,headRefName,headRefOid,baseRefName,isDraft,state,isCrossRepository';
export function squashArgs(pr: number, sha: string, review: Review): string[] {
  return ['pr', 'merge', String(pr), '--squash', '--match-head-commit', shaSchema.parse(sha),
    '--subject', review.title, '--body', review.body];
}

export class GitHub {
  readonly root: string;
  readonly repo: string;
  private readonly command: typeof command;
  constructor(root: string, run = command, localGit = git) {
    this.root = root;
    this.command = run;
    const repoOf = (remote: string) => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote)?.[1];
    const repo = repoOf(localGit(root, 'remote', 'get-url', 'origin'));
    const pushUrls = localGit(root, 'remote', 'get-url', '--all', '--push', 'origin').split('\n');
    if (!repo || pushUrls.length !== 1 || repoOf(pushUrls[0]) !== repo) throw new Error('Expected one matching GitHub origin for fetch and push');
    this.repo = repo;
  }
  private execute(args: string[], label: string): string {
    const env = { ...childEnv(), GH_PROMPT_DISABLED: '1', GH_TOKEN: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN };
    return checked(this.command('gh', args, this.root, env), label);
  }
  private gh(...args: string[]): string {
    return this.execute([...args, '--repo', `github.com/${this.repo}`], `gh ${args.slice(0, 2).join(' ')}`);
  }
  private api(method: string, path: string, ...fields: string[]): string {
    return this.execute(['api', '--hostname', 'github.com', '--method', method, `repos/${this.repo}/${path}`,
      ...fields.flatMap(field => [field.startsWith('labels[]=') ? '-F' : '-f', field])], `GitHub REST ${method} ${path}`);
  }
  find(head: string, base: string): PR | undefined {
    const raw = this.gh('pr', 'list', '--head', head, '--base', base, '--state', 'all', '--limit', '100', '--json', fields);
    const prs = z.array(prSchema).parse(JSON.parse(raw)).filter(pr =>
      !pr.isCrossRepository && pr.headRefName === head && pr.baseRefName === base);
    if (prs.length > 1) throw new Error('More than one PR for this item and night');
    return prs[0];
  }
  jobPRs(head: string): PR[] {
    const raw = this.gh('pr', 'list', '--head', head, '--state', 'all', '--limit', '100', '--json', fields);
    return z.array(prSchema).parse(JSON.parse(raw)).filter(pr => !pr.isCrossRepository && pr.headRefName === head);
  }
  mergeCommit(number: number): string {
    return z.object({ merge_commit_sha: shaSchema }).parse(JSON.parse(this.api('GET', `pulls/${number}`))).merge_commit_sha;
  }
  nightCommits(base: string, branch: string): { sha: string; parents: { sha: string }[] }[] {
    const sha = shaSchema.parse(base);
    const result = z.object({ total_commits: z.number(), status: z.enum(['ahead', 'identical']), commits: z.array(z.object({
      sha: shaSchema, parents: z.array(z.object({ sha: shaSchema })),
    })) }).parse(JSON.parse(this.api('GET', `compare/${sha}...${encodeURIComponent(branch)}`)));
    if (result.total_commits !== result.commits.length) throw new Error('Incomplete GitHub commit comparison');
    return result.commits;
  }
  view(number: number): PR {
    return prSchema.parse(JSON.parse(this.gh('pr', 'view', String(number), '--json', fields)));
  }
  open(head: string, base: string, review: Review): PR {
    const existing = this.find(head, base);
    if (existing) return existing;
    this.gh('pr', 'create', '--head', head, '--base', base, '--draft', '--title', review.title, '--body', review.body);
    const pr = this.find(head, base);
    if (!pr) throw new Error('Created PR was not found');
    return pr;
  }
  update(number: number, review: Review): void {
    this.api('PATCH', `pulls/${number}`, `title=${review.title}`, `body=${review.body}`);
  }
  clearRejection(number: number): void {
    const raw = this.api('GET', `issues/${number}/labels?per_page=100`);
    const labels = z.array(z.object({ name: z.string() })).parse(JSON.parse(raw));
    if (labels.some(label => label.name === 'alibi-rejected')) this.api('DELETE', `issues/${number}/labels/alibi-rejected`);
  }
  ready(pr: number): void { this.gh('pr', 'ready', String(pr)); }
  draft(pr: PR): void { if (!pr.isDraft) this.gh('pr', 'ready', String(pr.number), '--undo'); }
  reject(pr: PR): void {
    this.draft(pr);
    this.ensureRejectionLabel();
    this.api('POST', `issues/${pr.number}/labels`, 'labels[]=alibi-rejected');
  }
  private ensureRejectionLabel(): void {
    try { this.api('GET', 'labels/alibi-rejected'); }
    catch (error) {
      if (!String(error).includes('HTTP 404')) throw error;
      this.api('POST', 'labels', 'name=alibi-rejected', 'color=b60205', 'description=Alibi verification rejected this draft');
    }
  }
  health(): boolean {
    const raw = this.execute(['api', '--hostname', 'github.com', `repos/${this.repo}`], 'GitHub health');
    return z.object({ full_name: z.string() }).parse(JSON.parse(raw)).full_name.toLowerCase() === this.repo.toLowerCase();
  }
  nightDraft(branch: string, review: Review, updateExisting = true): string | undefined {
    const existing = this.find(branch, 'main');
    if (existing) {
      if (existing.state !== 'OPEN' || !existing.isDraft) throw new Error('Existing night PR is not an open draft; left unchanged');
      if (updateExisting) this.update(existing.number, review);
      return existing.url;
    }
    const comparison = this.api('GET', `compare/main...${encodeURIComponent(branch)}`);
    if (!z.object({ ahead_by: z.number() }).parse(JSON.parse(comparison)).ahead_by) return;
    const opened = this.open(branch, 'main', review);
    if (opened.state !== 'OPEN' || !opened.isDraft) throw new Error('Night PR is not an open draft; left unchanged');
    return opened.url;
  }
  publishNight(branch: string, review: Review): void {
    const pr = this.find(branch, 'main');
    if (!pr || pr.state !== 'OPEN' || !pr.isDraft) throw new Error('Night PR is not an open draft; left unchanged');
    const current = z.object({ title: z.string(), body: z.string().nullable() })
      .parse(JSON.parse(this.api('GET', `pulls/${pr.number}`)));
    if (current.title !== review.title || current.body?.trimEnd() !== review.body.trimEnd()) this.update(pr.number, review);
  }
  main(): string {
    return z.object({ object: z.object({ sha: shaSchema }) })
      .parse(JSON.parse(this.api('GET', 'git/ref/heads/main'))).object.sha;
  }
  merge(pr: number, sha: string, review: Review): void {
    this.gh(...squashArgs(pr, sha, review));
  }
}
