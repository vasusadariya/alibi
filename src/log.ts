import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Clean = (text: string) => string;
export type Emit = (event: string, data?: Record<string, unknown>) => void;
export function createLog(home: string, run: string, clean: Clean): Emit {
  const folder = join(home, 'runs', run);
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
