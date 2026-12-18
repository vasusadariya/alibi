import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (Object.hasOwn(process.env, 'SONAR_TOKEN')) throw new Error('Run with env -u SONAR_TOKEN');
const dist = resolve(process.argv[2], 'node_modules/@future-agi/omega-core/dist');
const { createShellSubagentProfile, SubagentSupervisor } = await import(pathToFileURL(join(dist, 'subagents.js')));
const { LocalSandbox } = await import(pathToFileURL(join(dist, 'index.js')));
const root = process.argv[3] ?? await mkdtemp(join(tmpdir(), 'alibi-tirion-'));
if (process.argv[3]) await mkdir(root);
const supervisor = new SubagentSupervisor();
const sandbox = new LocalSandbox({ root, inheritEnv: false, timeoutMs: 920_000 });
const task = 'Create exactly one file named omega-proof.txt containing omega proof and a final newline. Use the file-writing tool. Do not commit, push, open PRs, or edit any other file.';
try {
  console.log(execFileSync('git', ['init', '--initial-branch=main', root], { encoding: 'utf8' }).trim());
  process.env.SONAR_TOKEN = 'alibi-nonsecret-canary';
  const profile = createShellSubagentProfile({
    command: '/bin/sh', cwd: root, timeoutMs: 915_000,
    args: ['-c', 'if [ "${SONAR_TOKEN+x}" ]; then exit 86; fi; echo "SONAR_TOKEN absent before exec" >&2; exec tirion "$@"', 'tirion',
      '--prompt', task, '--format', 'result-json', '--timeout', '900',
      '--mode', 'build', '--access', 'workspace', '--prompt-permission-mode', 'fail-on-ask', '--ephemeral',
      '--session-storage-dir', join(tmpdir(), 'alibi-child-sessions')],
  });
  const start = await supervisor.start({ profile, sandbox, task, stdin: task });
  const end = await supervisor.wait(start.id);
  console.log(JSON.stringify({ status: end.status, exitCode: end.result?.exitCode, error: end.error }));
  if (end.result?.stderr) console.log(end.result.stderr.trim());
  if (end.result?.stdout) console.log(end.result.stdout.trim());
  const status = execFileSync('git', ['-C', root, 'status', '--short', '--untracked-files=all'], { encoding: 'utf8' }).trim();
  console.log(status || '(no git changes)');
  const contents = await readFile(join(root, 'omega-proof.txt'), 'utf8').catch(() => null);
  console.log(`Expected file contents: ${contents === 'omega proof\n' ? 'verified' : 'not verified'}`);
  if (end.status !== 'succeeded' || status !== '?? omega-proof.txt' || contents !== 'omega proof\n') process.exitCode = 1;
} finally {
  delete process.env.SONAR_TOKEN;
  supervisor.dispose();
  await sandbox.dispose();
  await rm(root, { recursive: true });
}
