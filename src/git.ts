import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEnvFiles, present } from './config.ts';
import type { Config } from './config.ts';
import { hash, runIdPattern, shaSchema } from './model.ts';
import { checked, command } from './process.ts';
import { JobStopped } from './service.ts';

export function git(root: string, ...args: string[]): string {
  return checked(command('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], root), `git ${args[0]}`);
}

export function cleanHead(root: string): string {
  if (git(root, 'status', '--porcelain=v1', '--untracked-files=all')) throw new Error('Expected a clean worktree');
  return shaSchema.parse(git(root, 'rev-parse', 'HEAD'));
}

function refs(root: string, ref: string, execute = git): string | undefined {
  const result = execute(root, 'ls-remote', '--refs', 'origin', ref);
  return result ? shaSchema.parse(result.split('\t')[0]) : undefined;
}

const jobRef = new RegExp(`^alibi/${runIdPattern.source}-[0-9a-f]{16}(?:-retry)?$`);
const nightRef = new RegExp(`^branch-night-${runIdPattern.source}$`);

export class UnsafeGitRef extends JobStopped {
  constructor(operation: 'push' | 'deletion') { super(`Unsafe ${operation} ref: invalid Alibi branch name`); }
}

export function deleteJobBranch(root: string, branch: string, expected: string, execute = git): boolean {
  if (!jobRef.test(branch)) throw new UnsafeGitRef('deletion');
  const sha = shaSchema.parse(expected);
  const ref = `refs/heads/${branch}`;
  const remote = refs(root, ref, execute);
  if (!remote) return true;
  if (remote !== sha) return false;
  execute(root, 'push', `--force-with-lease=${ref}:${sha}`, 'origin', `:${ref}`);
  return true;
}

export function push(root: string, sha: string, branch: string, execute = git): void {
  if (!nightRef.test(branch) && !jobRef.test(branch)) throw new UnsafeGitRef('push');
  shaSchema.parse(sha);
  const ref = `refs/heads/${branch}`;
  if (refs(root, ref, execute) !== sha) execute(root, 'push', 'origin', `${sha}:${ref}`);
}

export function ensureNight(target: string, branch: string): string {
  const ref = `refs/heads/${branch}`;
  if (!refs(target, ref)) {
    const main = refs(target, 'refs/heads/main');
    if (!main) throw new Error('origin/main is missing');
    git(target, 'fetch', '--no-tags', 'origin', 'refs/heads/main');
    push(target, main, branch);
  }
  git(target, 'fetch', '--no-tags', 'origin', ref);
  return shaSchema.parse(git(target, 'rev-parse', 'FETCH_HEAD'));
}

export function linkDependencies(path: string, target: string): void {
  const source = join(target, 'node_modules');
  if (!lstatSync(realpathSync(source)).isDirectory()) throw new Error('Install target dependencies first');
  const link = join(path, 'node_modules');
  if (!present(link)) symlinkSync(source, link, 'dir');
  if (!lstatSync(link).isSymbolicLink() || readlinkSync(link) !== source) throw new Error('Unexpected node_modules in worktree');
  git(path, 'check-ignore', '--', 'node_modules');
}

export class Trees {
  readonly target: string;
  readonly root: string;
  constructor(config: Config) {
    this.target = config.target;
    this.root = join(config.worktrees, hash(config.target).slice(0, 16));
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) throw new Error('Unsafe worktree directory');
    if (realpathSync(git(this.target, 'rev-parse', '--show-toplevel')) !== this.target) throw new Error('TARGET_REPO must be the checkout root');
  }
  path(name: string): string {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid worktree name');
    return join(this.root, name);
  }
  private verify(path: string): void {
    const lines = git(this.target, 'worktree', 'list', '--porcelain', '-z').split('\0');
    if (realpathSync(path) !== path || !lines.includes(`worktree ${path}`)) throw new Error('Refusing to use unmanaged worktree');
  }
  open(name: string, sha: string, branch?: string): string {
    shaSchema.parse(sha);
    const path = this.path(name);
    if (present(path)) {
      this.verify(path);
      checkEnvFiles(path);
      const ref = git(path, 'rev-parse', '--abbrev-ref', 'HEAD');
      if (ref !== (branch ?? 'HEAD')) throw new Error('Unexpected worktree branch');
      git(path, 'reset', '--hard', sha);
      git(path, 'clean', '-fd');
    } else {
      const args = branch ? ['-B', branch] : ['--detach'];
      git(this.target, 'worktree', 'add', ...args, path, sha);
    }
    checkEnvFiles(path);
    linkDependencies(path, this.target);
    cleanHead(path);
    return path;
  }
  close(name: string): void {
    const path = this.path(name);
    if (!present(path)) return;
    this.verify(path);
    git(this.target, 'worktree', 'remove', '--force', path);
  }
}

export function fileBlob(root: string, file: string, store = false): string {
  return shaSchema.parse(git(root, 'hash-object', '--no-filters', ...(store ? ['-w'] : []), '--', file));
}

export function restoreBlob(root: string, file: string, blob: string): void {
  const path = join(root, file);
  if (realpathSync(path) !== path) throw new Error('Cannot restore a blob through a symlink');
  const result = command('git', ['-C', root, 'cat-file', 'blob', shaSchema.parse(blob)], root);
  checked(result, 'Read fix snapshot');
  writeFileSync(path, result.stdout);
  if (fileBlob(root, file) !== blob) throw new Error('Could not reproduce exact fix snapshot');
}

export function commit(path: string, files: string | string[], title: string): string {
  git(path, 'reset', '--mixed', 'HEAD');
  git(path, '--literal-pathspecs', 'add', '--', ...[files].flat());
  git(path, 'commit', '--no-gpg-sign', '-m', title);
  return cleanHead(path);
}
