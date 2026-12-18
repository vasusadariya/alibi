import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunWatch } from '../src/watch.ts';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'alibi-watch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const watch = new RunWatch(home);
  function log(run: string, contents: string) {
    const folder = join(home, 'runs', run);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'run.jsonl');
    writeFileSync(path, contents);
    return path;
  }
  return { home, watch, log };
}

const event = (event: string, props = {}) => JSON.stringify({ ts: '2026-12-20T18:42:07.113Z', event, ...props }) + '\n';

test('watch waits without creating state, then follows complete log lines without repeats', t => {
  const { home, watch, log } = fixture(t);
  assert.deepEqual(watch.poll(), []);
  assert.deepEqual(readdirSync(home), []);
  const first = event('check', { run: '2026-12-20', item: 'a1b2', name: 'mutants', ok: true, detail: '7 of 8 caught' });
  const second = Buffer.from(event('step-end', { step: 'gate', detail: 'résumé' }));
  const split = second.indexOf(Buffer.from('é')) + 1;
  const path = log('2026-12-20', first + '\nnot json\n');
  appendFileSync(path, second.subarray(0, split));
  assert.deepEqual(watch.poll(), ['18:42:07 2026-12-20 a1b2 check mutants passed 7 of 8 caught']);
  assert.deepEqual(watch.poll(), []);
  appendFileSync(path, second.subarray(split));
  assert.deepEqual(watch.poll(), ['18:42:07 step-end gate résumé']);
  assert.deepEqual(watch.poll(), []);
  assert.deepEqual(readFileSync(path), Buffer.concat([Buffer.from(first + '\nnot json\n'), second]));
  assert.deepEqual(readdirSync(home), ['runs']);
});

test('watch uses latest log activity, with numeric run suffixes breaking ties', t => {
  const { watch, log } = fixture(t);
  const lower = log('2026-12-20-2', event('second'));
  const higher = log('2026-12-20-10', event('tenth'));
  const prior = log('2026-12-19', event('resumed prior night'));
  const at = new Date('2026-12-20T18:00:00Z');
  for (const path of [lower, higher]) utimesSync(path, at, at);
  utimesSync(prior, new Date(0), new Date(0));
  assert.deepEqual(watch.poll(), ['18:42:07 tenth']);
  const later = new Date('2026-12-20T19:00:00Z');
  utimesSync(prior, later, later);
  assert.deepEqual(watch.poll(), ['18:42:07 resumed prior night']);
});

test('watch bounds initial history and sanitizes short output', t => {
  const { watch, log } = fixture(t);
  const records = Array.from({ length: 22 }, (_, i) => event(`event ${i}`)).join('');
  log('2026-12-20', records + event('retry', { detail: `Gave up\n\x1b ${'long '.repeat(100)}ignored` }));
  const lines = watch.poll();
  assert.equal(lines.length, 20);
  assert.equal(lines[0], '18:42:07 event 3');
  assert.match(lines.at(-1)!, /^18:42:07 retry Gave up long .*…$/);
  assert.equal(lines.at(-1)!.length, 200);
  assert.doesNotMatch(lines.at(-1)!, /[\n\x1b]|ignored/);
});
