import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from './config.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { checkTestLock, processGroupAlive, TestBusy } from './lock.ts';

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

export const testDrainMs = 30_000;
export async function waitForTestLock(lock: string, limit = testDrainMs): Promise<void> {
  const deadline = Date.now() + limit;
  while (true) {
    try { checkTestLock(lock); return; }
    catch (error) {
      const remaining = deadline - Date.now();
      if (!(error instanceof TestBusy) || remaining <= 0) throw error;
      await delay(Math.min(100, remaining));
    }
  }
}

export type TestResult = Result & { unavailable?: string };
export async function testCommand(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  folder: string, timeout: number, owner = process.pid, drainMs = testDrainMs): Promise<TestResult> {
  try { await waitForTestLock(join(folder, 'test.lock'), drainMs); }
  catch (error) {
    if (!(error instanceof TestBusy)) throw error;
    return { code: null, stdout: '', stderr: '', timedOut: false, unavailable: error.message };
  }
  const isTs = import.meta.url.endsWith('.ts');
  const wrapper = fileURLToPath(new URL(isTs ? './test-child.ts' : './test-child.js', import.meta.url));
  const flags = isTs ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...flags, wrapper, folder, String(owner), file, ...args],
    { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', timedOut = false;
  const pid = child.pid;
  child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout = (stdout + text).slice(-128_000); });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-128_000); });
  let timer: NodeJS.Timeout | undefined;
  const done = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
    timer = setTimeout(() => { timedOut = true; resolve(null); }, timeout);
  });
  try {
    const code = await done;
    const alive = () => pid !== undefined && processGroupAlive(pid);
    const signal = (value: NodeJS.Signals) => {
      try { if (pid !== undefined) process.kill(-pid, value); }
      catch (error) {
        // A live but unsignalable group still owns the lock. The bounded drain below fails the check.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') stderr += '\nCould not signal the test process group';
      }
    };
    if (timedOut || alive()) {
      const deadline = Date.now() + drainMs;
      const forceAt = Date.now() + Math.min(250, drainMs / 2);
      let forced = false;
      signal('SIGTERM');
      while (alive() && Date.now() < deadline) {
        if (!forced && Date.now() >= forceAt) { signal('SIGKILL'); forced = true; }
        await delay(Math.max(1, Math.min(50, deadline - Date.now())));
      }
      if (alive()) return { code: null, stdout, stderr, timedOut, unavailable: 'Test process group did not exit after stopping tests' };
    }
    return { code, stdout, stderr, timedOut, ...(code === 125 || (!timedOut && (code === 124 || code === null))
      ? { unavailable: 'Alibi test supervisor could not complete the tests' } : {}) };
  } finally {
    clearTimeout(timer);
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}
