import { LocalSandbox } from '@future-agi/omega-core';
import { createShellSubagentProfile, SubagentSupervisor } from '@future-agi/omega-core/subagents';
import { guardedTirion } from '../src/tirion-guard.ts';

const [folder, root, mode] = process.argv.slice(2);
const supervisor = new SubagentSupervisor();
const sandbox = new LocalSandbox({ mode: 'local', root, inheritEnv: false });
try {
  const profile = createShellSubagentProfile({ ...guardedTirion([mode], folder), cwd: root, timeoutMs: 10_000 });
  const start = await supervisor.start({ profile, sandbox, task: 'fake prompt', stdin: 'fake prompt' });
  const end = await supervisor.wait(start.id);
  process.stdout.write(JSON.stringify(end.result));
} finally {
  supervisor.dispose();
  await sandbox.dispose();
}
