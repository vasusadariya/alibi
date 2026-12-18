import { spawn } from 'node:child_process';
import { registerTirionGroup } from './tirion-guard.ts';

async function run(): Promise<number> {
  const [folder, owner, ...args] = process.argv.slice(2);
  const ownsChild = () => process.ppid === Number(owner);
  if (!folder || !ownsChild()) throw new Error('Tirion parent is no longer running');
  const release = registerTirionGroup(folder);
  // Omega sends SIGTERM to the whole group. Stay alive to reap Tirion rather
  // than clearing the lock early if Tirion ignores that signal.
  const term = () => {};
  process.on('SIGTERM', term);
  const watch = setInterval(() => {
    if (!ownsChild()) process.kill(-process.pid, 'SIGKILL');
  }, 100);
  try {
    if (!ownsChild()) throw new Error('Tirion parent is no longer running');
    return await new Promise<number>((resolve, reject) => {
      const child = spawn('tirion', args, { stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
  } finally {
    clearInterval(watch);
    process.off('SIGTERM', term);
    release();
  }
}

try {
  process.exitCode = await run();
} catch {
  console.error('Alibi Tirion guard could not run Tirion');
  process.exitCode = 125;
}
