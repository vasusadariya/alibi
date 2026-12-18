import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from './config.ts';
import { checkTestLock } from './lock.ts';

export type Result = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
export function command(file: string, args: string[], cwd: string, env = childEnv(), timeout = 120_000): Result {
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  if (result.error && (result.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw result.error;
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: Boolean(result.error) };
}

export function checked(result: Result, label: string): string {
  if (result.code !== 0) {
    const failure = result.timedOut ? 'timed out' : `failed (exit ${result.code})`;
    throw new Error(`${label} ${failure}: ${result.stderr.trim().slice(-1600)}`);
  }
  return result.stdout.trimEnd();
}

export async function testCommand(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  folder: string, timeout: number, owner = process.pid): Promise<Result> {
  const lock = join(folder, 'test.lock');
  checkTestLock(lock);
  const isTs = import.meta.url.endsWith('.ts');
  const wrapper = fileURLToPath(new URL(isTs ? './test-child.ts' : './test-child.js', import.meta.url));
  const flags = isTs ? ['--experimental-strip-types'] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...flags, wrapper, folder, String(owner), file, ...args],
      { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const pid = child.pid;
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) {
        try { process.kill(-pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error);
        }
      }
    }, timeout);
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-128_000); });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-128_000); });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 125) reject(new Error('Alibi test supervisor failed; tests did not complete'));
      else resolve({ code, stdout, stderr, timedOut });
    });
  });
}
