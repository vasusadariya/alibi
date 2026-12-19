import { LocalSandbox } from '@future-agi/omega-core';
import { createShellSubagentProfile, SubagentSupervisor } from '@future-agi/omega-core/subagents';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reclaimTirionLock } from '../src/tirion-guard.ts';

const [mode] = process.argv.slice(2);
const root = process.cwd();
const folder = resolve(root, '..');
reclaimTirionLock(folder);
const supervisor = new SubagentSupervisor();
const sandbox = new LocalSandbox({ mode: 'local', root, inheritEnv: false, env: { TIRION_BINARY: resolve(folder, 'fake-tirion') } });
try {
  const wrapper = fileURLToPath(new URL('./tirion-child-fixture.ts', import.meta.url));
  const profile = createShellSubagentProfile({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', wrapper],
    cwd: root, timeoutMs: 10_000 });
  const task = mode === 'receipt' ? 'fake prompt\n--mode build' : mode === 'denial' ? 'deny read' : 'keep running';
  const stdin = JSON.stringify({ owner: process.pid, task, seconds: 10, readOnly: mode === 'receipt' });
  const start = await supervisor.start({ profile, sandbox, task, stdin });
  const end = await supervisor.wait(start.id);
  process.stdout.write(JSON.stringify(end.result));
} finally {
  supervisor.dispose();
  await sandbox.dispose();
}
