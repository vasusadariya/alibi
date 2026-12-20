import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lockOwner } from './lock.ts';
import type { DrillSession, Killed, Point } from './drill.ts';
import { message } from './log.ts';

export type ProcessRow = { pid: number; parent: number; group: number; start: string; state: string; command: string };
export type ProcessTable = Map<number, ProcessRow>;

export function parseProcessTable(output: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of output.trimEnd().split('\n')) {
    let cursor = 0;
    const field = () => {
      while (cursor < line.length && /\s/.test(line[cursor])) cursor++;
      const start = cursor;
      while (cursor < line.length && !/\s/.test(line[cursor])) cursor++;
      return { start, end: cursor, value: line.slice(start, cursor) };
    };
    const pid = field().value, parent = field().value, group = field().value;
    const weekday = field(), month = field(), day = field(), time = field(), year = field();
    const state = field().value;
    while (cursor < line.length && /\s/.test(line[cursor])) cursor++;
    const command = line.slice(cursor);
    if (![pid, parent, group].every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) ||
        !/^\d+$/.test(day.value) || !weekday.value || !month.value ||
        !/^\d\d:\d\d:\d\d$/.test(time.value) || !/^\d{4}$/.test(year.value) || !state || !command || /[\r\u2028\u2029]/.test(command)) {
      throw new Error('Unexpected ps row; refusing to signal processes');
    }
    const start = line.slice(weekday.start, year.end);
    if (!state.startsWith('Z')) table.set(+pid, { pid: +pid, parent: +parent, group: +group, start, state, command });
  }
  return table;
}

export function processes(): ProcessTable {
  const result = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,lstart=,stat=,command='],
    { encoding: 'utf8', timeout: 2_000, env: { ...process.env, LC_ALL: 'C' } });
  if (result.error || result.status !== 0) throw new Error('Cannot verify process identities with ps');
  return parseProcessTable(result.stdout);
}

// A process that is still starting, or a list that moved between two scans. Nothing was signalled.
export class NotReady extends Error {}
export const settleMs = 15_000;

const same = (a: ProcessRow | undefined, b: ProcessRow) => a?.pid === b.pid && a.start === b.start && a.command === b.command;
const script = (row: ProcessRow, file: string) => row.command.startsWith(`${process.execPath} `) &&
  (` ${row.command} `).includes(` ${file} `);

function descends(table: ProcessTable, pid: number, root: number): boolean {
  const visited = new Set<number>();
  while (pid > 1 && !visited.has(pid)) {
    if (pid === root) return true;
    visited.add(pid);
    pid = table.get(pid)?.parent ?? 0;
  }
  return false;
}

export type Owned = { supervisor: ProcessRow; groups: ProcessRow[]; members: ProcessRow[]; supervisorChildren: ProcessRow[] };
export type Scripts = { supervisor: string; worker: string; tirion: string; test: string };
export function owned(table: ProcessTable, captured: ProcessRow, folder: string, files: Scripts,
  requireWorker: boolean): Owned | undefined {
  const supervisor = table.get(captured.pid);
  if (!supervisor || !same(supervisor, captured) || supervisor.parent !== process.pid || !script(supervisor, files.supervisor)) {
    throw new Error('Supervisor identity changed; refusing to signal processes');
  }
  const runOwner = lockOwner(join(folder, 'run.lock'));
  if (requireWorker && runOwner !== supervisor.pid) return;
  const groups: ProcessRow[] = [];
  const members: ProcessRow[] = [];
  function add(lock: string, file: string, parent: number): ProcessRow | undefined {
    const pid = lockOwner(join(folder, lock));
    if (pid === undefined) return;
    if (!Number.isSafeInteger(pid) || pid < 2) throw new Error(`Invalid ${lock} PID`);
    const leader = table.get(pid);
    const group = [...table.values()].filter(row => row.group === pid);
    if (!group.length && !leader) return; // Stale lock with no living process.
    if (!leader || pid < 2 || leader.group !== pid || !script(leader, file) ||
        !descends(table, leader.parent, parent)) throw new NotReady(`Unverified ${lock} process group; refusing to signal it`);
    // Descendant commands may run in the target checkout, not in Alibi. Their
    // provenance is the validated, detached Alibi wrapper and the parent chain.
    if (group.some(row => !descends(table, row.pid, pid))) throw new NotReady(`Unowned member of ${lock} process group`);
    groups.push(leader);
    members.push(...group);
    return leader;
  }
  const worker = add('crew.lock', files.worker, supervisor.pid);
  if (requireWorker && !worker) return;
  if (worker) {
    add('tirion.lock', files.tirion, worker.pid);
    add('test.lock', files.test, worker.pid);
  }
  const supervisorChildren = [...table.values()].filter(row => row.pid !== supervisor.pid &&
    descends(table, row.pid, supervisor.pid) && !members.some(member => member.pid === row.pid));
  if (supervisorChildren.some(row => row.group !== supervisor.group || (worker && descends(table, row.pid, worker.pid)))) {
    throw new NotReady('Unregistered detached child; refusing to signal an incomplete kill list');
  }
  return { supervisor, groups, members, supervisorChildren };
}

export function killOwned(first: Owned, second: Owned): void {
  if (!same(first.supervisor, second.supervisor) || first.groups.length !== second.groups.length ||
      !second.groups.every(leader => first.groups.some(row => same(row, leader))) ||
      first.members.length !== second.members.length || !second.members.every(member => first.members.some(row => same(row, member)))) {
    throw new NotReady('Process identities changed before the kill; no signals sent');
  }
  // No awaited work or process scan between signalling the supervisor and its groups.
  process.kill(second.supervisor.pid, 'SIGKILL');
  for (const leader of second.groups) {
    try { process.kill(-leader.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

export function launchDrillSession(home: string, folder: string, files: Scripts, args: string[],
  env: NodeJS.ProcessEnv, onError: (error: Error) => void, settle = settleMs): DrillSession {
  const child = spawn(process.execPath, args, { cwd: home, detached: true, stdio: 'inherit', env });
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', error => { exited = true; onError(error); });
  const captured = child.pid === undefined ? undefined : processes().get(child.pid);
  async function attempt(point?: Point, workerPid?: number): Promise<Killed | undefined> {
    if (exited || !child.pid) return;
    if (!captured) throw new Error('Original supervisor identity was not captured; no signals sent');
    const first = owned(processes(), captured, folder, files, point !== undefined);
    if (!first) return;
    if (point && first.groups[0]?.pid !== workerPid) throw new Error('Checkpoint worker no longer owns the crew lock');
    const kind = (row: ProcessRow) => script(row, files.worker) ? 'worker' : script(row, files.tirion) ? 'Tirion' : 'tests';
    if (point === 'Tirion edit') {
      const group = first.groups[1];
      if (!group || !script(group, files.tirion) || !first.members.some(row => row.group === group.pid && row.pid !== group.pid)) return;
    }
    const second = owned(processes(), captured, folder, files, point !== undefined);
    if (!second) return;
    const at = Date.now();
    killOwned(first, second);
    const running = ['supervisor', ...second.groups.map(kind), ...(point ? [point] : [])].join(', ');
    try { await waitUntilGone(second); return { at, running, gone: true }; }
    catch (error) { return { at, running, gone: false, drainError: message(error) }; }
  }
  let unsettledSince: number | undefined;
  return {
    pid: child.pid,
    alive: () => !exited,
    async kill(point, workerPid) {
      // The caller polls a checkpoint again; a shutdown has no later poll, so it retries here.
      const end = Date.now() + settle;
      for (;;) {
        try {
          const result = await attempt(point, workerPid);
          unsettledSince = undefined;
          return result;
        } catch (error) {
          if (!(error instanceof NotReady)) throw error;
          if (point) unsettledSince ??= Date.now();
          const giveUp = point && unsettledSince !== undefined ? unsettledSince + settle : end;
          if (Date.now() >= giveUp) throw new Error(`${error.message} (unchanged for ${settle / 1000} seconds)`);
          if (point) return;
          await delay(50);
        }
      }
    },
  };
}

export async function waitUntilGone(owned: Owned, timeout = 5_000): Promise<void> {
  const end = Date.now() + timeout;
  for (;;) {
    const table = processes();
    if (!same(table.get(owned.supervisor.pid), owned.supervisor) &&
        !owned.supervisorChildren.some(row => same(table.get(row.pid), row)) &&
        ![...table.values()].some(row => owned.groups.some(group => group.pid === row.group))) return;
    if (Date.now() >= end) throw new Error('A killed process group is still present; no restart attempted');
    await delay(50);
  }
}
