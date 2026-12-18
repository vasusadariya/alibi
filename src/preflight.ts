import { describeModelRoute } from '@future-agi/omega-core';
import { childEnv, localDatabase, type Config } from './config.ts';
import { command } from './process.ts';
import { Sonar } from './sonar.ts';
import { tirionExecutable } from './tirion-guard.ts';

type Probes = { gh(): boolean; sonar(): Promise<boolean>; database(url: URL): boolean };

export function preflightProbes(config: Config, env = process.env, run = command): Probes {
  return {
    gh: () => run('gh', ['auth', 'status', '--hostname', 'github.com'], config.target,
      { ...childEnv(), GH_PROMPT_DISABLED: '1', GH_TOKEN: env.GH_TOKEN ?? env.GITHUB_TOKEN }, 10_000).code === 0,
    sonar: () => new Sonar(config).health(),
    database: url => {
      const result = run('psql', ['-X', '-w', '-Atqc', 'SELECT 1'], config.target, { ...childEnv(),
        PGHOST: url.hostname, PGPORT: url.port || '5432', PGCONNECT_TIMEOUT: '5',
        PGUSER: decodeURIComponent(url.username) || undefined,
        ['PG' + 'PASSWORD']: decodeURIComponent(url.password) || undefined,
        PGDATABASE: decodeURIComponent(url.pathname.slice(1)) || undefined,
      }, 10_000);
      return result.code === 0 && result.stdout.trim() === '1';
    },
  };
}

export async function preflight(config: Config, env = process.env, probes = preflightProbes(config, env)): Promise<void> {
  try { tirionExecutable(env.TIRION_BINARY); }
  catch { throw new Error('Night preflight: set TIRION_BINARY to a trusted absolute executable path'); }
  const model = env.ALIBI_MODEL?.trim();
  if (!model || model !== env.ALIBI_MODEL || !/^[\w-]+:[^\s]+$/.test(model)) {
    throw new Error('Night preflight: set ALIBI_MODEL to vendor:model');
  }
  let groups: readonly (readonly string[])[];
  try { groups = describeModelRoute(model, { env }).requiredEnv; }
  catch { throw new Error('Night preflight: ALIBI_MODEL has no valid Omega provider route'); }
  for (const group of groups) if (!group.some(name => env[name]?.trim())) {
    throw new Error(`Night preflight: set ${group.join(' or ')} for ALIBI_MODEL`);
  }
  if (!config.token.trim()) throw new Error('Night preflight: set SONAR_TOKEN');
  const database = new URL(localDatabase(config.database));
  // Keep probe errors generic: a command or provider may include credentials in its own diagnostics.
  const check = async (probe: () => boolean | Promise<boolean>, reason: string) => {
    let ok: boolean;
    try { ok = await probe(); } catch { ok = false; }
    if (!ok) throw new Error(`Night preflight: ${reason}`);
  };
  await check(probes.gh, 'GitHub sign-in failed; check gh auth status for github.com');
  await check(probes.sonar, 'SONAR_TOKEN could not be validated by SonarQube');
  await check(() => probes.database(database), 'cannot query the local TEST_DATABASE_URL; check Postgres, credentials and psql');
}
