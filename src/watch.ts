import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { redactEnv } from './config.ts';
import { message } from './log.ts';
import { validRunId } from './model.ts';

const readLimit = 64 * 1024;
const historyLines = 20;
const eventSchema = z.object({
  ts: z.string().optional(), run: z.string().optional(), event: z.string().min(1),
  item: z.string().nullish(), step: z.string().optional(), name: z.string().optional(),
  detail: z.string().optional(), ok: z.boolean().optional(),
  verdict: z.object({ explanation: z.string().optional() }).optional(),
});

function formatEvent(line: string): string | undefined {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return; }
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return;
  const { ts, run, item, event, step, name, verdict, detail, ok } = parsed.data;
  let result: string | undefined;
  if (ok !== undefined) result = ok ? 'passed' : 'failed';
  const text = redactEnv([ts?.match(/T(\d\d:\d\d:\d\d)/)?.[1], run, item, event, step, name, result, verdict?.explanation ?? detail]
    .filter(Boolean).join(' ')).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

// The active worker and supervisor both append here, including after a resume.
// Choose by log activity, not today's date, since yesterday's run may still be active.
function latestLog(runs: string): string | undefined {
  try {
    let latest: { path: string; name: string; modified: number } | undefined;
    for (const dir of readdirSync(runs, { withFileTypes: true })) {
      if (!dir.isDirectory() || !validRunId.test(dir.name)) continue;
      const path = join(runs, dir.name, 'run.jsonl');
      const info = statSync(path, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      if (!latest || info.mtimeMs > latest.modified || (info.mtimeMs === latest.modified &&
          dir.name.localeCompare(latest.name, 'en', { numeric: true }) > 0)) {
        latest = { path, name: dir.name, modified: info.mtimeMs };
      }
    }
    return latest?.path;
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

type Cursor = { path: string; identity: string; offset: number; partial: Buffer; discarding: boolean };
const empty = Buffer.alloc(0);

// Only complete records are emitted. Keep at most one bounded partial record between polls.
function readLines(cursor: Cursor, chunk: Buffer): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
    if (!cursor.discarding) {
      const tail = chunk.subarray(start, end);
      if (cursor.partial.length + tail.length <= readLimit) {
        const line = formatEvent(Buffer.concat([cursor.partial, tail]).toString('utf8'));
        if (line) lines.push(line);
      }
    }
    cursor.partial = empty;
    cursor.discarding = false;
    start = end + 1;
  }
  const tail = chunk.subarray(start);
  if (cursor.partial.length + tail.length > readLimit) {
    cursor.discarding = true;
    cursor.partial = empty;
  }
  if (!cursor.discarding && tail.length) cursor.partial = Buffer.concat([cursor.partial, tail]);
  return lines;
}

export class RunWatch {
  private cursor?: Cursor;
  private readonly runs: string;
  constructor(home: string) { this.runs = join(home, 'runs'); }

  poll(): string[] {
    const path = latestLog(this.runs);
    if (!path) return [];
    let fd: number;
    try { fd = openSync(path, 'r'); }
    catch (error) {
      if (missing(error)) {
        return [];
      }
      throw error;
    }
    try {
      const { size, dev, ino } = fstatSync(fd);
      const identity = `${dev}:${ino}`;
      const previous = this.cursor;
      const initial = previous?.path !== path || previous.identity !== identity || previous.offset > size;
      if (initial) {
        const offset = Math.max(0, size - readLimit);
        this.cursor = { path, identity, offset, partial: empty, discarding: offset > 0 };
      }
      const cursor = this.cursor!;
      const count = Math.min(readLimit, size - cursor.offset);
      if (count <= 0) return [];
      const bytes = Buffer.alloc(count);
      const read = readSync(fd, bytes, 0, count, cursor.offset);
      cursor.offset += read;
      const lines = readLines(cursor, bytes.subarray(0, read));
      return initial ? lines.slice(-historyLines) : lines;
    } finally { closeSync(fd); }
  }
}

async function watch(): Promise<void> {
  const log = new RunWatch(fileURLToPath(new URL('..', import.meta.url)));
  process.stdout.write('Following the latest Alibi run log (Ctrl+C to close).\n');
  for (;;) {
    const lines = log.poll();
    if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
    await setTimeout(1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await watch(); }
  catch (error) {
    console.error(redactEnv(message(error)));
    process.exitCode = 1;
  }
}
