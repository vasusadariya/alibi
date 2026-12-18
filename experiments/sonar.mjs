import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [mode, checkout, prefix, output, ref, base, head, lcov] = process.argv.slice(2);
const token = process.env.SONAR_TOKEN;
const organization = process.env.SONAR_ORG;
const project = process.env.SONAR_PROJECT_KEY;
if (!token || !/^[\w.-]+$/.test(organization ?? '') || !/^[\w.:-]+$/.test(project ?? '') || !project.endsWith('_radar')) {
  throw new Error('Expected credentials and a Radar Cloud project key');
}
const isExperimentRef = (value) => /^alibi-exp\/(coverage|night|item)$/.test(value ?? '');
if (mode === 'branch' ? !isExperimentRef(ref) : !(mode === 'pr' && /^\d+$/.test(ref ?? '') && head === 'alibi-exp/item' && ['main', 'alibi-exp/night'].includes(base))) {
  throw new Error('Refusing to scan outside the experiment');
}
const host = 'https://sonarcloud.io';
const redact = (text) => text?.replaceAll(token, '[REDACTED]') ?? '';
const useCoverage = lcov && lcov !== '-';
if (useCoverage && !existsSync(lcov)) throw new Error('LCOV report does not exist');
const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, env: { PATH: process.env.PATH }, encoding: 'utf8' });
if (git.status !== 0 || !/^[a-f0-9]{40}$/.test(git.stdout.trim())) throw new Error('Expected a real git checkout');
const sha = git.stdout.trim();
const working = resolve(output, 'scan');
mkdirSync(output, { recursive: true });
rmSync(working, { recursive: true, force: true });
const args = [
  `-Dsonar.host.url=${host}`, `-Dsonar.organization=${organization}`, `-Dsonar.projectKey=${project}`,
  '-Dsonar.sources=src', '-Dsonar.tests=tests', `-Dsonar.working.directory=${working}`,
  `-Dsonar.scm.revision=${sha}`, '-Dsonar.qualitygate.wait=true', '-Dsonar.qualitygate.timeout=120',
  ...(mode === 'branch' ? [`-Dsonar.branch.name=${ref}`] : [`-Dsonar.pullrequest.key=${ref}`, `-Dsonar.pullrequest.branch=${head}`, `-Dsonar.pullrequest.base=${base}`]),
  ...(useCoverage ? [`-Dsonar.javascript.lcov.reportPaths=${resolve(lcov)}`] : []),
];
const scanner = resolve(prefix, 'node_modules/.bin/sonar-scanner-npm');
console.log(redact([scanner, ...args].join(' ')));
const result = spawnSync(scanner, args, {
  cwd: checkout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SONAR_USER_HOME: resolve(prefix, 'cache'), SONAR_TOKEN: token },
});
if (result.stdout) console.log(redact(result.stdout).trimEnd());
if (result.stderr) console.error(redact(result.stderr).trimEnd());
if (result.error) console.error(redact(result.error.message));
console.log(`Scanner exit: ${result.status}`);

async function api(path, params) {
  const url = new URL(path, host);
  url.search = new URLSearchParams(params);
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    console.log(redact(`GET ${url.pathname}${url.search} -> HTTP ${response.status} ${text}`));
    return response.ok ? JSON.parse(text) : null;
  } catch (error) {
    console.log(redact(`GET ${url.pathname} failed: ${error.message}`));
    return null;
  }
}
const report = join(working, 'report-task.txt');
let analysisId;
if (existsSync(report)) {
  const taskId = readFileSync(report, 'utf8').match(/^ceTaskId=(\S+)$/m)?.[1];
  if (taskId) analysisId = (await api('/api/ce/task', { id: taskId }))?.task?.analysisId;
}
if (analysisId) await api('/api/qualitygates/project_status', { analysisId });
else console.log('No exact-analysis quality gate available (no analysis ID).');
if (analysisId && useCoverage && mode === 'branch') {
  await api('/api/measures/component', { component: project, branch: ref, metricKeys: 'coverage,line_coverage,branch_coverage' });
}
process.exitCode = result.status ?? 1;
