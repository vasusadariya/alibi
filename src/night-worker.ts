import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { present, readConfig, redactEnv } from './config.ts';
import { omegaCrew } from './crew.ts';
import { Ledger } from './ledger.ts';
import { checkTestLock, claimLock, ownsRunLock } from './lock.ts';
import { createLog, message } from './log.ts';
import { NightControl, realClock } from './night-control.ts';
import { NightLoop } from './night-loop.ts';
import { runtime } from './runtime.ts';
import { Halt, NightStop } from './service.ts';
import { checkTirionLock } from './tirion-guard.ts';

async function worker(date: string, owner: number): Promise<void> {
  const home = fileURLToPath(new URL('..', import.meta.url));
  const folder = join(home, '.alibi');
  const lock = join(folder, 'run.lock');
  if (!ownsRunLock(lock, owner)) throw new Error('Night supervisor does not own the run lock');
  const path = join(folder, 'ledger.sqlite');
  const release = claimLock(path, join(folder, 'crew.lock'));
  const ledger = new Ledger(path, redactEnv);
  const emit = createLog(home, date, redactEnv);
  ledger.eventDate = date;
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop);
  try {
    const state = ledger.run(date);
    if (!state || state.end !== undefined) throw new Error('Expected an unfinished night');
    const config = readConfig(home);
    ledger.bind(config.target, config.project, config.database);
    const control = new NightControl(ledger, state, realClock, emit, () => {
      if (!ownsRunLock(lock, owner)) throw new Error('Night supervisor lock was lost; leaving the job resumable');
      return stopping || present(join(folder, 'STOP'));
    });
    try {
      // Omega's detached group can outlive the old worker. Do not even construct
      // the runtime (which inspects the worktree) while that group can still write.
      checkTirionLock(folder);
      // A detached test from a dead worker still owns the database lock.
      await control.retry('wait for previous test process', () => checkTestLock(join(folder, 'test.lock')));
      const ports = runtime(config, ledger, folder, date, (event, data) => {
        control.save();
        emit(event, data);
      }, {
        run: state, owner, retry: control.retry, seconds: control.editSeconds,
      });
      state.stop = await new NightLoop(control, { ...ports, ask: omegaCrew(join(folder, 'omega.sqlite'), process.env.ALIBI_MODEL) }).work();
    } catch (error) {
      if (!(error instanceof NightStop || error instanceof Halt)) throw error;
      state.stop = error.message;
      control.record('brake', { detail: state.stop });
    }
    control.save();
  } catch (error) {
    const detail = message(error);
    ledger.event(null, 'worker error', { detail });
    emit('worker error', { detail });
    throw error;
  } finally {
    process.off('SIGTERM', stop);
    ledger.close();
    release();
  }
}

try {
  await worker(process.argv[2], Number(process.argv[3]));
} catch (error) {
  console.error(redactEnv(message(error)));
  process.exitCode = 1;
}
