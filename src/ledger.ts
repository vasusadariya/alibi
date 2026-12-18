import { DatabaseSync } from 'node:sqlite';
import { hash } from './model.ts';
import type { Clean } from './log.ts';
import type { Check, Outcome, Plan, Status } from './model.ts';
import type { Gate } from './sonar.ts';

export const steps = ['prepare', 'pin', 'prove', 'fix', 'recheck', 'gate', 'merge', 'close'] as const;
export type Step = typeof steps[number];
export type Item = {
  id: string; issueKey: string; status: Status; step: Step; reworks: number;
  plan?: Plan; reason?: string; outcome?: Outcome; base?: string;
  witnessSha?: string; witnessHash?: string; existingChecks?: Check[];
  fixBase?: string; fixBaseBlob?: string; fixBlob?: string; fixSha?: string; pr?: number; gatedSha?: string; analysisId?: string;
  issueClosed?: boolean; branchRefreshed?: boolean; mergeStarted?: boolean;
  witnessChecks?: Check[]; fixChecks?: Check[]; gateResult?: Gate;
};
type Night = { date: string; baseline?: string; scanned?: string };

export class Ledger {
  readonly db: DatabaseSync;
  readonly clean: Clean;
  constructor(path: string, clean: Clean = value => value) {
    this.clean = clean;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS night (key INTEGER PRIMARY KEY CHECK(key = 1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS binding (key INTEGER PRIMARY KEY CHECK(key = 1), identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY, issue TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, item TEXT, name TEXT, data TEXT);`);
  }
  bind(target: string, project: string, database: string): void {
    const identity = hash(JSON.stringify([target, project, new URL(database).host, new URL(database).pathname]));
    this.db.prepare('INSERT OR IGNORE INTO binding VALUES (1, ?)').run(identity);
    if (this.db.prepare('SELECT identity FROM binding').get()?.identity !== identity) {
      throw new Error('Ledger belongs to another target, project or local test database');
    }
  }
  night(today: string, newNight = false): Night {
    const row = this.db.prepare('SELECT data FROM night WHERE key = 1').get();
    const current = row && JSON.parse(String(row.data)) as Night;
    if (!current) return this.saveNight({ date: today });
    if (!newNight || current.date === today) return current;
    const unfinished = this.db.prepare(`SELECT id FROM item
      WHERE json_extract(data, '$.status') NOT IN ('merged', 'dropped', 'skipped') LIMIT 1`).get();
    if (unfinished) throw new Error('Cannot start a new night while an item is unfinished');
    return this.saveNight({ date: today });
  }
  saveNight(night: Night): Night {
    this.db.prepare('INSERT OR REPLACE INTO night VALUES (1, ?)').run(JSON.stringify(night));
    return night;
  }
  item(id: string): Item | undefined { return this.lookup('SELECT data FROM item WHERE id = ?', id); }
  byIssue(key: string): Item | undefined { return this.lookup('SELECT data FROM item WHERE issue = ?', key); }
  private lookup(query: string, key: string): Item | undefined {
    const row = this.db.prepare(query).get(key);
    return row && JSON.parse(String(row.data)) as Item;
  }
  private json(data: unknown): string {
    return JSON.stringify(data, (_key, value: unknown) => typeof value === 'string' ? this.clean(value) : value);
  }
  save(item: Item, update: Partial<Item> = {}): void {
    const next = { ...item, ...update };
    this.db.prepare(`INSERT INTO item VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE
      SET issue = excluded.issue, data = excluded.data`).run(next.id, next.issueKey, this.json(next));
    Object.assign(item, update);
  }
  event(item: string | null, name: string, data: unknown): void {
    this.db.prepare('INSERT INTO event (ts, item, name, data) VALUES (?, ?, ?, ?)')
      .run(new Date().toISOString(), item, name, this.json(data));
  }
  close(): void { this.db.close(); }
}
