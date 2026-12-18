import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { claimLock, ownsRunLock } from './lock.ts';

// The detached supervisor owns the DB lock even if the CLI is killed.
const [folder, cliPid, file, ...args] = process.argv.slice(2);
if (!folder || !cliPid || !file) throw new Error('Missing internal test process arguments');
try {
  const release = claimLock(join(folder, 'ledger.sqlite'), join(folder, 'test.lock'), true);
  try {
    if (!ownsRunLock(join(folder, 'run.lock'), Number(cliPid))) throw new Error('Alibi run already stopped');
    process.exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(file, args, { stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', code => code === null ? reject(new Error('Test process terminated by signal')) : resolve(code));
    });
  } finally { release(); }
} catch {
  console.error('Alibi test supervisor could not run the tests');
  process.exitCode = 125;
}
