import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { claimLock, ownsRunLock } from './lock.ts';

// The detached supervisor owns the DB lock even if the CLI is killed.
const [folder, cliPid, file, ...args] = process.argv.slice(2);
if (!folder || !cliPid || !file) throw new Error('Missing internal test process arguments');
try {
  const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'test.lock'), true);
  let started = false;
  const stop = () => {}; // Keep the supervisor alive to reap its immediate child on group SIGTERM.
  process.on('SIGTERM', stop);
  try {
    if (!ownsRunLock(join(folder, 'run.lock'), Number(cliPid))) throw new Error('Alibi run already stopped');
    process.exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(file, args, { stdio: 'inherit' });
      started = child.pid !== undefined;
      child.on('error', reject);
      child.on('exit', code => resolve(code ?? 124));
    });
  } finally {
    process.off('SIGTERM', stop);
    // A descendant can still be alive after its direct parent exited. Do not release the lease early.
    if (!started) release();
  }
} catch {
  console.error('Alibi test supervisor could not run the tests');
  process.exitCode = 125;
}
