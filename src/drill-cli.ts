import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GitHub } from './github.ts';
import { Ledger } from './ledger.ts';
import { nightOptions } from './night-control.ts';
import { localDate } from './night.ts';
import { nextRunId } from './supervisor.ts';
import { runDrill, writeDrill, type DrillSession, type Point } from './drill.ts';
import { launchDrillSession, processes } from './drill-process.ts';
import { readConfig } from './config.ts';
import { message, type Clean } from './log.ts';

export async function drillCommand(home: string, file: string, args: string[], clean: Clean): Promise<void> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('The drill needs POSIX process groups and ps');
  nightOptions(args);
  const folder = join(home, '.alibi');
  const path = join(folder, 'ledger.sqlite');
  const read = <T>(fn: (ledger: Ledger) => T): T | undefined => {
    if (!existsSync(path)) return;
    const ledger = new Ledger(path, clean, true);
    try {
      // A first launch may have created the SQLite file before its schema.
      if (!ledger.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'night_event'").get()) return;
      return fn(ledger);
    } finally { ledger.close(); }
  };
  const today = localDate();
  const date = read(ledger => {
    if (ledger.unfinished()) throw new Error('An unfinished night exists; resume with npm run night');
    return nextRunId(ledger, today);
  }) ?? today;
  processes(); // Fail before starting anything if identity verification is unavailable.
  const github = new GitHub(readConfig(home).target);
  const base = github.main();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const extension = file.endsWith('.ts') ? '.ts' : '.js';
  const files = { supervisor: file, worker: join(home, extension === '.ts' ? 'src' : 'dist', `night-worker${extension}`),
    tirion: join(home, extension === '.ts' ? 'src' : 'dist', `tirion-child${extension}`),
    test: join(home, extension === '.ts' ? 'src' : 'dist', `test-child${extension}`) };
  try {
    const result = await runDrill(date, base, {
      run: () => read(ledger => ledger.run(date)),
      history: after => read(ledger => ledger.history(date, after)) ?? [],
      items: () => read(ledger => ledger.items(date)) ?? [],
      main: () => github.main(), view: pr => github.view(pr), mergeCommit: pr => github.mergeCommit(pr),
      jobPRs: branch => github.jobPRs(branch), nightCommits: (sha, branch) => github.nightCommits(sha, branch),
      stop: () => controller.signal.aborted,
      launch(point?: Point, resume = false): DrillSession {
        // Same executable and arguments as npm run night, without an npm/shell parent in the kill list.
        const flags = extension === '.ts' ? ['--experimental-strip-types'] : [];
        return launchDrillSession(home, folder, files, [...flags, file, 'night', ...args],
          { ...process.env, ALIBI_DRILL_POINT: point ?? '', ALIBI_DRILL_RUN: date,
            ALIBI_DRILL_OWNER: String(process.pid), ALIBI_DRILL_RESUME: resume ? '1' : '' },
          error => console.error(clean(message(error))));
      },
    });
    console.log(writeDrill(home, date, result, clean));
    if (result.checks.some(check => !check.ok)) throw new Error('Drill failed; see the audit. Resume an unfinished night with npm run night');
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
