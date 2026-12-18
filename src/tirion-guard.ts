import { spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const defaultFolder = fileURLToPath(new URL('../.alibi', import.meta.url));

export function guardedTirion(args: string[], folder = defaultFolder): { command: string; args: string[] } {
  const isTs = import.meta.url.endsWith('.ts');
  const child = fileURLToPath(new URL(isTs ? './tirion-child.ts' : './tirion-child.js', import.meta.url));
  const flags = ['--disable-warning=ExperimentalWarning', ...(isTs ? ['--experimental-strip-types'] : [])];
  return { command: process.execPath, args: [...flags, child, folder, String(process.pid), ...args] };
}

function group(path: string): number | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) throw new Error('Invalid Tirion guard lock file');
    const pid = Number(readlinkSync(path));
    if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Invalid Tirion guard PID');
    return pid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function groupRunning(pid: number): boolean {
  if (!groupExists(pid)) return false;
  // On hosts that do not promptly reap adopted children, kill(0) also sees zombies.
  const result = spawnSync('/bin/ps', ['-ax', '-o', 'pgid=', '-o', 'stat='], { encoding: 'utf8', timeout: 2000 });
  if (result.error || result.status !== 0) return groupExists(pid);
  const members = result.stdout.trim().split('\n').map(line => line.trim().split(/\s+/)).filter(([pgid]) => Number(pgid) === pid);
  return members.length ? members.some(([, state]) => !state?.startsWith('Z')) : groupExists(pid);
}

function check(path: string): number | undefined {
  const pid = group(path);
  if (pid !== undefined && groupRunning(pid)) throw new Error(`A previous Tirion process group is still running (PID ${pid})`);
  return pid;
}

// Call with the crew lock held, before creating or resetting a worktree.
export function checkTirionLock(folder: string): void {
  check(join(folder, 'tirion.lock'));
}

// Omega starts the wrapper as a detached POSIX group leader. The real child must stay
// in that group, and the lock must exist before it is allowed to start.
export function registerTirionGroup(folder: string): () => void {
  if (process.platform === 'win32') throw new Error('Tirion guard requires POSIX process groups');
  process.kill(-process.pid, 0);
  const path = join(folder, 'tirion.lock');
  const db = new DatabaseSync(join(folder, 'ledger.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    if (check(path) !== undefined) unlinkSync(path);
    symlinkSync(String(process.pid), path);
    db.exec('COMMIT');
  } finally { db.close(); }
  return () => { if (group(path) === process.pid) unlinkSync(path); };
}
