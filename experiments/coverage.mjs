import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (Object.hasOwn(process.env, 'SONAR_TOKEN')) throw new Error('Run with env -u SONAR_TOKEN');
const repo = resolve(process.env.TARGET_REPO);
const output = resolve(process.argv[2]);
const database = process.env.DATABASE_URL;
const url = new URL(database);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname) || url.search || url.hash) {
  throw new Error('Refusing DATABASE_URL: requires localhost Postgres without query overrides');
}
for (const file of ['.env.local', '.env.test']) {
  if (existsSync(join(repo, file))) throw new Error(`Refusing target with ${file}`);
}
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
if (pkg.scripts.test !== 'tsx --test --test-concurrency=1 tests/*.test.ts') throw new Error('Target test script changed');
const files = readdirSync(join(repo, 'tests')).filter((file) => file.endsWith('.test.ts')).sort().map((file) => `tests/${file}`);
if (!files.length) throw new Error('No test files');
mkdirSync(output, { recursive: true });
const env = { ...process.env, RUN_DB_TESTS: '1', DATABASE_URL: database, DIRECT_URL: database };
const args = ['--test', '--test-concurrency=1', '--experimental-test-coverage', '--test-reporter=tap', '--test-reporter-destination=stdout', '--test-reporter=lcov', `--test-reporter-destination=${join(output, 'lcov.info')}`, ...files];
console.log(`RUN_DB_TESTS=1 node_modules/.bin/tsx ${args.join(' ')}`);
const result = spawnSync(join(repo, 'node_modules/.bin/tsx'), args, { cwd: repo, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
function redact(text) {
  return text?.replaceAll(database, '[DATABASE_URL redacted]') ?? '';
}
writeFileSync(join(output, 'tests.tap'), redact(result.stdout));
writeFileSync(join(output, 'tests.stderr'), redact(result.stderr));
console.log(redact(result.stdout).trimEnd());
if (result.stderr) console.error(redact(result.stderr).trimEnd());
if (result.error) throw result.error;
console.log(`Test exit: ${result.status}`);
const lcov = join(output, 'lcov.info');
if (existsSync(lcov)) console.log(`lcov source records: ${readFileSync(lcov, 'utf8').split('\n').filter((line) => line.startsWith('SF:')).length}`);
process.exitCode = result.status ?? 1;
