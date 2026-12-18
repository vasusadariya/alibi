import { z } from 'zod';
import { childEnv } from './config.ts';
import { git } from './git.ts';
import { prSchema, shaSchema } from './model.ts';
import type { PR } from './model.ts';
import { checked, command } from './process.ts';
import type { Review } from './pr-review.ts';

const fields = 'number,url,headRefName,headRefOid,baseRefName,isDraft,state,isCrossRepository';
export function squashArgs(pr: number, sha: string): string[] {
  return ['pr', 'merge', String(pr), '--squash', '--match-head-commit', shaSchema.parse(sha)];
}

export class GitHub {
  readonly root: string;
  readonly repo: string;
  constructor(root: string) {
    this.root = root;
    const repoOf = (remote: string) => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote)?.[1];
    const repo = repoOf(git(root, 'remote', 'get-url', 'origin'));
    const pushUrls = git(root, 'remote', 'get-url', '--all', '--push', 'origin').split('\n');
    if (!repo || pushUrls.length !== 1 || repoOf(pushUrls[0]) !== repo) throw new Error('Expected one matching GitHub origin for fetch and push');
    this.repo = repo;
  }
  private gh(...args: string[]): string {
    const env = { ...childEnv(), GH_PROMPT_DISABLED: '1', GH_TOKEN: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN };
    return checked(command('gh', [...args, '--repo', `github.com/${this.repo}`], this.root, env), `gh ${args.slice(0, 2).join(' ')}`);
  }
  find(head: string, base: string): PR | undefined {
    const raw = this.gh('pr', 'list', '--head', head, '--base', base, '--state', 'all', '--limit', '100', '--json', fields);
    const prs = z.array(prSchema).parse(JSON.parse(raw)).filter(pr => !pr.isCrossRepository);
    if (prs.length > 1) throw new Error('More than one PR for this item and night');
    return prs[0];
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
    this.gh('pr', 'edit', String(number), '--title', review.title, '--body', review.body);
  }
  clearRejection(number: number): void {
    const raw = this.gh('pr', 'view', String(number), '--json', 'labels');
    const { labels } = z.object({ labels: z.array(z.object({ name: z.string() })) }).parse(JSON.parse(raw));
    if (labels.some(label => label.name === 'alibi-rejected')) this.gh('pr', 'edit', String(number), '--remove-label', 'alibi-rejected');
  }
  ready(pr: number): void { this.gh('pr', 'ready', String(pr)); }
  draft(pr: PR): void { if (!pr.isDraft) this.gh('pr', 'ready', String(pr.number), '--undo'); }
  reject(pr: PR): void {
    this.draft(pr);
    this.gh('label', 'create', 'alibi-rejected', '--color', 'b60205', '--description', 'Alibi verification rejected this draft', '--force');
    this.gh('pr', 'edit', String(pr.number), '--add-label', 'alibi-rejected');
  }
  merge(pr: number, sha: string): void {
    this.gh(...squashArgs(pr, sha));
  }
}
