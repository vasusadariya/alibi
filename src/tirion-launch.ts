import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { refusalReader, type Refusal } from './tirion-refusal.ts';
import { z } from 'zod';
import { nightLimits } from './config.ts';
import { registerTirionGroup, tirionExecutable } from './tirion-guard.ts';

const requestSchema = z.object({
  owner: z.number().int().min(2), task: z.string().min(1),
  seconds: z.number().int().min(1).max(nightLimits.editSeconds), readOnly: z.boolean(), paths: z.array(z.string()).max(2).optional(),
}).strict();
type Request = z.infer<typeof requestSchema>;

async function launch(binary: string, request: Request): Promise<number> {
  const folder = request.readOnly ? undefined : mkdtempSync(join(tmpdir(), 'alibi-tirion-'));
  const resultFile = folder ? join(folder, 'receipt.json') : undefined;
  const args = ['--prompt', '-', '--mode', request.readOnly ? 'ask' : 'build',
    '--access', request.readOnly ? 'manual' : 'workspace', '--prompt-permission-mode', 'fail-on-ask',
    '--format', resultFile ? 'jsonl' : 'result-json', '--timeout', `${request.seconds}`, '--ephemeral'];
  if (resultFile) args.push('--result-file', resultFile);
  try { return await new Promise<number>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['pipe', resultFile ? 'pipe' : 'inherit', resultFile ? 'ignore' : 'inherit'] });
    let refusal: Refusal | undefined;
    const readRefusal = refusalReader(process.cwd(), request.paths);
    if (child.stdout) createInterface({ input: child.stdout }).on('line', line => {
      refusal = readRefusal(line) ?? refusal;
    });
    let inputError: Error | undefined;
    child.once('error', reject);
    child.once('close', code => {
      if (inputError) { reject(inputError); return; }
      if (resultFile) {
        let receipt: Record<string, unknown> = {};
        try { receipt = JSON.parse(readFileSync(resultFile, 'utf8')); } catch { /* Missing or interrupted result. */ }
        process.stdout.write(JSON.stringify({ ...receipt, alibi_refusal: refusal }));
      }
      resolve(code ?? 1);
    });
    child.stdin!.on('error', (error: NodeJS.ErrnoException) => {
      // Preserve Tirion's exit status if it exits before reading the prompt.
      if (error.code !== 'EPIPE') inputError = error;
    });
    child.stdin!.end(request.task, 'utf8');
  }); } finally { if (folder) rmSync(folder, { recursive: true, force: true }); }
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
