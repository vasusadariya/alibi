import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../src/ledger.ts';

test('Ledger constructor waits for busy_timeout instead of failing when DB is locked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-lock-'));
  const dbPath = join(dir, 'test.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE test (id INT); BEGIN EXCLUSIVE; INSERT INTO test VALUES (1);');
    db.close();

    const locker = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec('BEGIN EXCLUSIVE;');
      console.log('locked');
      setTimeout(() => {
        try { db.exec('COMMIT;'); } catch {}
        try { db.close(); } catch {}
      }, 1500);
    `], { stdio: ['ignore', 'pipe', 'ignore'] });

    let output = '';
    locker.stdout.on('data', chunk => {
      output += chunk.toString();
    });

    while (!output.includes('locked')) {
      await delay(50);
    }

    const start = Date.now();
    const ledger = new Ledger(dbPath);
    const duration = Date.now() - start;

    assert.ok(ledger.db, 'Ledger successfully opened');
    assert.ok(duration >= 1000, `Expected ledger constructor to wait at least 1000ms, took ${duration}ms`);

    locker.kill();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
