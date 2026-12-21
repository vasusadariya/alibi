import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { safeRunId, createLog } from '../src/log.ts';

test('safeRunId accepts valid run IDs and rejects invalid ones', () => {
  assert.equal(safeRunId('2026-12-21'), '2026-12-21');
  assert.equal(safeRunId('2026-12-21-2'), '2026-12-21-2');
  assert.equal(safeRunId('A1_b-c'), 'A1_b-c');

  for (const invalid of ['../x', 'a/b', '.', '', 'a'.repeat(65), '-foo', '_foo']) {
    assert.throws(() => safeRunId(invalid), /Invalid run ID/);
  }
});

test('createLog validates run ID and path traversal', () => {
  assert.doesNotThrow(() => createLog('/tmp', '2026-12-21', text => text));
  assert.throws(() => createLog('/tmp', '../x', text => text), /Invalid run ID/);
});
