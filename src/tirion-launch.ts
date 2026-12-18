import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { nightLimits } from './config.ts';
import { registerTirionGroup, tirionExecutable } from './tirion-guard.ts';

const requestSchema = z.object({
  owner: z.number().int().min(2), task: z.string().min(1),
  seconds: z.number().int().min(1).max(nightLimits.editSeconds), readOnly: z.boolean(),
}).strict();
type Request = z.infer<typeof requestSchema>;

function launch(binary: string, request: Request): Promise<number> {
  const args = ['--prompt', '-', '--mode', request.readOnly ? 'ask' : 'build',
    '--access', request.readOnly ? 'manual' : 'workspace', '--prompt-permission-mode', 'fail-on-ask',
    '--format', 'result-json', '--timeout', `${request.seconds}`, '--ephemeral'];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['pipe', 'inherit', 'inherit'] });
    let inputError: Error | undefined;
    child.once('error', reject);
    child.once('close', code => {
      if (inputError) reject(inputError);
      else resolve(code ?? 1);
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // Preserve Tirion's exit status if it exits before reading the prompt.
      if (error.code !== 'EPIPE') inputError = error;
    });
    child.stdin.end(request.task, 'utf8');
  });
}

export async function runTirionChild(folder: string): Promise<number> {
  const request = requestSchema.parse(JSON.parse(readFileSync(0, 'utf8')));
  const ownsChild = () => process.ppid === request.owner;
  if (!ownsChild()) throw new Error('Tirion parent is no longer running');
  const binary = tirionExecutable(process.env.TIRION_BINARY);
  const release = registerTirionGroup(folder);
  // Omega sends SIGTERM to the whole group. Keep the lock until Tirion exits,
  // even if it ignores the signal and Omega must escalate.
  const term = () => {};
  process.on('SIGTERM', term);
  const watch = setInterval(() => {
    if (!ownsChild()) process.kill(-process.pid, 'SIGKILL');
  }, 100);
  try {
    if (!ownsChild()) throw new Error('Tirion parent is no longer running');
    return await launch(binary, request);
  } finally {
    clearInterval(watch);
    process.off('SIGTERM', term);
    release();
  }
}
