import { spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function alive(pid: number, group = false): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid Alibi lock PID');
  try { process.kill(group ? -pid : pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    throw error;
  }
  // Zombies cannot own a lock. A group still owns it if any member is live.
  const args = group ? ['-ax', '-o', 'pgid=', '-o', 'stat='] : ['-p', String(pid), '-o', 'pid=', '-o', 'stat='];
  const ps = spawnSync('/bin/ps', args, { encoding: 'utf8', timeout: 2000 });
  return lockProcessesAlive(pid, ps);
}

export function lockProcessesAlive(pid: number, ps: { error?: Error; status: number | null; stdout: string }): boolean {
  if (ps.error || ps.status !== 0) return true; // Fail closed if identity inspection is unavailable.
  const members = ps.stdout.trim().split('\n').map(row => row.trim().split(/\s+/)).filter(([id]) => Number(id) === pid);
  return members.length === 0 || members.some(row => row.length !== 2 || !row[1].startsWith('Z'));
}

export function lockOwner(path: string): number | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) throw new Error('Invalid Alibi lock file');
    return Number(readlinkSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Serialize stale-owner checks and replacement so two restarts cannot both win.
export function claimLock(database: string, path: string, group = false): () => void {
  const db = new DatabaseSync(database);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    const pid = lockOwner(path);
    if (pid !== undefined) {
      if (alive(pid, group)) throw new Error(`Alibi is already running (PID ${pid})`);
      unlinkSync(path);
    }
    symlinkSync(String(process.pid), path);
    db.exec('COMMIT');
  } finally { db.close(); }
  return () => { if (lockOwner(path) === process.pid) unlinkSync(path); };
}

export function ownsRunLock(path: string, pid: number): boolean {
  return lockOwner(path) === pid && alive(pid);
}

export const processGroupAlive = (pid: number): boolean => alive(pid, true);

export class TestBusy extends Error {}

export function checkTestLock(path: string): void {
  const pid = lockOwner(path);
  if (pid === undefined) return;
  if (alive(pid, true)) throw new TestBusy(`A previous Alibi test process is still running (PID ${pid})`);
  // Only claimLock reclaims stale owners, under the SQLite transaction.
}
