import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Ledger } from '../src/ledger.ts';
import { claimLock, lockOwner } from '../src/lock.ts';

const [role, root, date, branchState, phase] = process.argv.slice(2);
const path = join(root, 'ledger.sqlite');
const forever = () => setInterval(() => {}, 1000);
const launch = (name: string, detached = true) => spawn(process.execPath,
  ['--experimental-strip-types', join(root, `${name}.ts`), name, root, date, branchState, phase], { detached, stdio: 'inherit' });
const id = 'abcdef0123456789';

if (role === 'supervisor') {
  const unlock = claimLock(path, join(root, 'run.lock'));
  try { await once(launch('worker'), 'exit'); } finally { unlock(); }
} else if (role === 'worker') {
  const unlock = claimLock(path, join(root, 'crew.lock'));
  const ledger = new Ledger(path);
  ledger.eventDate = date;
  const event = (name: string, step: string) => ledger.event(id, name, { step, attempt: 0 });
  if (phase !== 'Tirion edit' && phase !== 'unregistered') ledger.event(id, 'resume', {});
  if (phase === 'Tirion edit') {
    event('step-start', 'prepare');
    event('step-end', 'prepare');
    // Same order as a real night: the intent is saved before the wrappers exist or hold their locks.
    event('step-start', 'pin');
    ledger.event(id, 'intent', { step: 'pin', reworks: 0, name: 'Tirion edit', pid: process.pid });
    launch('test');
    const deadline = Date.now() + 5000;
    while (!lockOwner(join(root, 'test.lock')) && Date.now() < deadline) await delay(10);
    launch('tirion');
    forever();
  } else if (phase === 'unregistered') {
    launch('leaf'); // Detached, and never recorded in a lock.
    event('step-start', 'pin');
    ledger.event(id, 'intent', { step: 'pin', reworks: 0, name: 'Tirion edit', pid: process.pid });
    forever();
  } else if (phase === 'SonarQube gate') {
    event('step-start', 'pin');
    event('step-end', 'pin');
    event('step-start', 'gate');
    ledger.event(id, 'intent', { step: 'gate', reworks: 0, name: 'scan exact PR commit', pid: process.pid });
    forever();
  } else if (phase === 'Merge intent') {
    event('step-start', 'gate');
    event('step-end', 'gate');
    event('step-start', 'merge');
    if (branchState === 'merged') writeFileSync(join(root, 'fake-merged'), 'yes');
    ledger.event(id, 'merge intent', { step: 'merge', attempt: 0, pr: 7, pid: process.pid });
    forever();
  } else {
    event('step-start', 'merge');
    writeFileSync(join(root, 'fake-merged'), 'yes');
    event('step-end', 'merge');
    const item = ledger.item(id, date)!;
    ledger.save(item, { status: 'merged' });
    ledger.saveRun({ ...ledger.run(date)!, finalized: true });
    ledger.close();
    unlock();
  }
} else if (role === 'tirion' || role === 'test') {
  await delay(300);
  claimLock(path, join(root, `${role}.lock`), true);
  launch('leaf', false);
  forever();
} else forever();
