import { lstatSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} before starting Alibi`);
  return value;
}

export function localDatabase(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid TEST_DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1'].includes(url.hostname) || url.search || url.hash) {
    throw new Error('TEST_DATABASE_URL must use local Postgres without query overrides');
  }
  // libpq-style clients decode the host; avoid accepting unusual URL encodings.
  if (!/^postgres(?:ql)?:\/\/(?:[^/?#@]*@)?(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[^?#]*)?$/.test(value)) {
    throw new Error('Invalid TEST_DATABASE_URL authority');
  }
  return value;
}

export function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

export function checkEnvFiles(root: string): void {
  for (const file of ['.env.local', '.env.test']) {
    if (present(resolve(root, file))) throw new Error(`Refusing checkout containing ${file}`);
  }
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && resolve(root, rel) === path);
}

export function readConfig(home: string, env = process.env) {
  const database = localDatabase(required(env, 'TEST_DATABASE_URL'));
  const target = realpathSync(required(env, 'TARGET_REPO'));
  checkEnvFiles(target);
  const parent = dirname(target);
  const worktrees = resolve(parent, env.WORKTREE_DIR || 'alibi-worktrees');
  if (dirname(worktrees) !== parent || within(home, worktrees) || within(worktrees, home) ||
      worktrees === target || (present(worktrees) && realpathSync(worktrees) !== worktrees)) {
    throw new Error('WORKTREE_DIR must be a real sibling of TARGET_REPO, outside Alibi');
  }
  const organization = required(env, 'SONAR_ORG');
  const project = required(env, 'SONAR_PROJECT_KEY');
  if (!/^[\w.-]+$/.test(organization) || !/^[\w.:-]+$/.test(project)) {
    throw new Error('Invalid SonarQube organization or project key');
  }
  return { home, target, worktrees, database, organization, project, token: required(env, 'SONAR_TOKEN') };
}

export type Config = ReturnType<typeof readConfig>;
export const nightLimits = { hours: 6.5, jobs: 80, edits: 200, editSeconds: 900, failures: 5, crashes: 10,
  idleMs: 15 * 60_000, graceMs: 30 * 60_000 };

export function redactEnv(text: string, env = process.env): string {
  const names = ['SONAR_TOKEN', 'TEST_DATABASE_URL', 'GH_TOKEN', 'GITHUB_TOKEN', 'GEMINI_API_KEY', 'DISCORD_WEBHOOK_URL',
    ...Object.keys(env).filter(name => /_(?:API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY(?:_ID)?)$/.test(name))];
  return redact(text, names.map(name => env[name] ?? ''));
}

export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSH_AUTH_SOCK']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function redact(text: string, secrets: string[]): string {
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[redacted]');
  return text.replace(/\b(?:bearer|token)\s+[\w.=+/-]{12,}\b/gi, '[redacted]')
    .replace(/\b(?:sqa?_[a-z\d]{12,}|gh[pousr]_\w{12,}|github_pat_\w{12,})\b/gi, '[redacted]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[redacted database URL]');
}
