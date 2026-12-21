import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export type Clean = (text: string) => string;
export type Emit = (event: string, data?: Record<string, unknown>) => void;

export function safeRunId(run: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(run)) {
    throw new Error('Invalid run ID');
  }
  return run;
}

export function createLog(home: string, run: string, clean: Clean): Emit {
  safeRunId(run);
  const base = resolve(home, 'runs');
  const folder = resolve(base, run);
  if (!folder.startsWith(base + sep)) {
    throw new Error('Invalid run ID path traversal');
  }
  mkdirSync(folder, { recursive: true });
  return (event, data = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), run, pid: process.pid, event, ...data },
      (_key, value: unknown) => typeof value === 'string' ? clean(value) : value);
    appendFileSync(join(folder, 'run.jsonl'), `${line}\n`, { mode: 0o600 });
    const { step, item, detail, verdict } = data;
    const explanation = (verdict as { explanation?: string } | undefined)?.explanation;
    console.log(clean([item, event, step, explanation ?? detail].filter(Boolean).join(' ')));
  };
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
