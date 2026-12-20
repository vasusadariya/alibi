import { DatabaseSync } from 'node:sqlite';
import { hash } from './model.ts';
import type { Clean } from './log.ts';
import type { Check, Outcome, Plan, Status } from './model.ts';
import type { Gate } from './sonar.ts';
import type { ReporterAnswer } from './reporter.ts';

export const steps = ['prepare', 'pin', 'prove', 'fix', 'recheck', 'gate', 'merge', 'close'] as const;
export type Step = typeof steps[number];
export type Item = {
  id: string; issueKey: string; status: Status; step: Step; reworks: number;
  plan?: Plan; reason?: string; retryOf?: string; priorReason?: string; outcome?: Outcome; base?: string;
  witnessSha?: string; witnessHash?: string; existingChecks?: Check[];
  pinBase?: string; priorFixHead?: string; pushedHeads?: string[];
  fixBase?: string; fixBaseBlob?: string; fixBlob?: string; fixSha?: string; pr?: number; gatedSha?: string; analysisId?: string;
  date?: string; issueKeys?: string[]; closures?: Record<string, boolean>;
  issueClosed?: boolean; branchRefreshed?: boolean; mergeStarted?: boolean;
  branchDeleted?: boolean; prUrl?: string; advice?: string; failureCause?: string; disposition?: 'blocked' | 'carried over';
  witnessChecks?: Check[]; fixChecks?: Check[]; gateResult?: Gate;
};
type Night = { date: string; baseline?: string; scanned?: string };
export type Phase = 'working' | 'idle' | 'outage' | 'paused';
export type Run = Night & {
  start: number; deadline: number; maxItems: number; paceMs?: number; lastJobAt?: number; end?: number; stop?: string; active?: string;
  queue: string[]; planned?: boolean; batch?: { id: number; jobs: string[] }; revision: number;
  jobs: number; edits: number; crashes: number; resumes: number; retries: number;
  failures?: { cause: string; count: number; last?: string }; before?: number; after?: number;
  phase: Phase; since: number; time: Record<Phase, number>; suspended?: number; waitingUntil?: number; power?: 'ac' | 'battery';
  draft?: string; draftNote?: string; plannerModel?: number; plannerFallback?: number; finishedAt?: string;
  reporter?: { origin: 'model' | 'fallback'; answer?: ReporterAnswer }; draftPrepared?: boolean; reporterPublished?: boolean;
  mainBefore?: string; mainUnchanged?: boolean; batterySince?: number; batteryMs?: number;
  finalized?: boolean; heartbeat?: number; rescan?: boolean; idleUntil?: number; outage?: { name: string; attempt: number; until: number; detail: string };
};

export class Ledger {
  readonly db: DatabaseSync;
  readonly clean: Clean;
  eventDate?: string;
  constructor(path: string, clean: Clean = value => value, readOnly = false) {
    this.clean = clean;
    this.db = new DatabaseSync(path, { readOnly });
    if (readOnly) { this.db.exec('PRAGMA busy_timeout = 5000'); return; }
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS night (key INTEGER PRIMARY KEY CHECK(key = 1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS binding (key INTEGER PRIMARY KEY CHECK(key = 1), identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, issue TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, item TEXT, name TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS night_run (date TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS night_snapshot (date TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job (date TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(date, id));
      CREATE TABLE IF NOT EXISTS job_issue (date TEXT NOT NULL, id TEXT NOT NULL, issue TEXT NOT NULL, PRIMARY KEY(date, id, issue));
      CREATE INDEX IF NOT EXISTS job_issue_key ON job_issue(date, issue);
      CREATE TABLE IF NOT EXISTS night_event (id INTEGER PRIMARY KEY, date TEXT NOT NULL, ts TEXT NOT NULL, item TEXT, name TEXT, data TEXT);`);
  }
  bind(target: string, project: string, database: string): void {
    const identity = hash(JSON.stringify([target, project, new URL(database).host, new URL(database).pathname]));
    this.db.prepare('INSERT OR IGNORE INTO binding VALUES (1, ?)').run(identity);
    if (this.db.prepare('SELECT identity FROM binding').get()?.identity !== identity) {
      throw new Error('Ledger belongs to another target, project or local test database');
    }
  }
  night(today: string, newNight = false): Night {
    const current = this.legacyNight();
    if (!current) return this.saveNight({ date: today });
    if (!newNight || current.date === today) return current;
    const unfinished = this.db.prepare(`SELECT id FROM item
      WHERE json_extract(data, '$.status') NOT IN ('merged', 'dropped', 'skipped') LIMIT 1`).get();
    if (unfinished) throw new Error('Cannot start a new night while an item is unfinished');
    return this.saveNight({ date: today });
  }
  legacyNight(): Night | undefined {
    const row = this.db.prepare('SELECT data FROM night WHERE key = 1').get();
    return row && JSON.parse(String(row.data)) as Night;
  }
  saveNight(night: Night): Night {
    this.db.prepare('INSERT OR REPLACE INTO night VALUES (1, ?)').run(JSON.stringify(night));
    return night;
  }
  snapshot(date: string): Night {
    return this.lookup<Night>('SELECT data FROM night_snapshot WHERE date = ?', date) ?? { date };
  }
  saveSnapshot(state: Night): void {
    this.db.prepare('INSERT OR REPLACE INTO night_snapshot VALUES (?, ?)').run(state.date, this.json(state));
  }
  run(date: string): Run | undefined {
    return this.lookup<Run>('SELECT data FROM night_run WHERE date = ?', date);
  }
  unfinished(): Run | undefined {
    const row = this.db.prepare(`SELECT data FROM night_run WHERE json_extract(data, '$.finalized') IS NOT 1 ORDER BY json_extract(data, '$.start'), date LIMIT 1`).get();
    return row && JSON.parse(String(row.data)) as Run;
  }
  saveRun(run: Run): Run {
    this.db.prepare('INSERT OR REPLACE INTO night_run VALUES (?, ?)').run(run.date, this.json(run));
    return run;
  }
  legacyItems(date: string): Item[] {
    if (this.legacyNight()?.date !== date) return [];
    return this.db.prepare('SELECT data FROM item').all().map(row => JSON.parse(String(row.data)) as Item);
  }
  items(date: string): Item[] {
    return this.db.prepare('SELECT data FROM job WHERE date = ? ORDER BY id').all(date)
      .map(row => JSON.parse(String(row.data)) as Item);
  }
  item(id: string, date?: string): Item | undefined {
    return date ? this.lookup('SELECT data FROM job WHERE date = ? AND id = ?', date, id)
      : this.lookup('SELECT data FROM item WHERE id = ?', id);
  }
  byIssue(key: string, date?: string): Item | undefined {
    return date ? this.lookup(`SELECT job.data FROM job JOIN job_issue USING(date, id)
      WHERE date = ? AND issue = ? ORDER BY (json_extract(job.data, '$.retryOf') IS NOT NULL) DESC, id LIMIT 1`, date, key)
      : this.lookup('SELECT data FROM item WHERE issue = ?', key);
  }
  private lookup<T = Item>(query: string, ...keys: string[]): T | undefined {
    const row = this.db.prepare(query).get(...keys);
    return row && JSON.parse(String(row.data)) as T;
  }
  private json(data: unknown): string {
    return JSON.stringify(data, (_key, value: unknown) => typeof value === 'string' ? this.clean(value) : value);
  }
  save(item: Item, update: Partial<Item> = {}): void {
    const next = { ...item, ...update };
    if (next.date) this.saveJob(next, next.date);
    else this.db.prepare(`INSERT INTO item VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE
      SET issue = excluded.issue, data = excluded.data`).run(next.id, next.issueKey, this.json(next));
    Object.assign(item, update);
  }
  private saveJob(item: Item, date: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO job VALUES (?, ?, ?)').run(date, item.id, this.json(item));
      const add = this.db.prepare('INSERT OR IGNORE INTO job_issue VALUES (?, ?, ?)');
      for (const key of item.issueKeys ?? [item.issueKey]) add.run(date, item.id, key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  event(item: string | null, name: string, data: unknown): void {
    const values = [new Date().toISOString(), item, name, this.json(data)] as const;
    if (this.eventDate) this.db.prepare('INSERT INTO night_event (date, ts, item, name, data) VALUES (?, ?, ?, ?, ?)')
      .run(this.eventDate, ...values);
    else this.db.prepare('INSERT INTO event (ts, item, name, data) VALUES (?, ?, ?, ?)').run(...values);
  }
  history(date: string, after = 0): { id: number; ts: string; item: string | null; name: string; data: Record<string, unknown> }[] {
    return this.db.prepare('SELECT id, ts, item, name, data FROM night_event WHERE date = ? AND id > ? ORDER BY id').all(date, after)
      .map(row => ({ id: Number(row.id), ts: String(row.ts), item: row.item === null ? null : String(row.item),
        name: String(row.name), data: JSON.parse(String(row.data)) }));
  }
  events(date: string, name: string): unknown[] {
    return this.db.prepare('SELECT data FROM night_event WHERE date = ? AND name = ? ORDER BY id').all(date, name)
      .map(row => JSON.parse(String(row.data)));
  }
  close(): void { this.db.close(); }
}
