import { git } from './git.ts';
import type { Check } from './model.ts';

export type Diff = { paths: string[]; lines: number; added: string[]; unsafeMode: boolean };
const suppression = /NOSONAR|eslint-disable|@ts-ignore|@ts-expect-error|\.(?:skip|only)\b/;
const configuration = /(?:^|\/)(?:package\.json|[^/]*(?:lock\.(?:json|yaml|yml)|\.lock|\.lockb)|\.github|\.circleci|\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|Jenkinsfile|sonar[^/]*\.(?:properties|json|ya?ml|toml))(?:\/|$)/i;

export function inspectDiff(root: string, base: string, file?: string): Diff {
  // Normalize the index so a staged change cannot hide behind an unstaged reversal.
  git(root, 'reset', '--mixed', 'HEAD');
  // Include untracked files without committing them. Disable rename heuristics and filters.
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  if (untracked.length) git(root, '--literal-pathspecs', 'add', '--intent-to-add', '--', ...untracked);
  const args = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = file ? [file] : [];
  const paths = git(root, ...args, '--name-only', '-z', base, '--', ...files).split('\0').filter(Boolean);
  const counts = git(root, ...args, '--numstat', '-z', base, '--', ...files).split('\0').filter(Boolean);
  const patch = git(root, ...args, '--no-color', '--unified=0', base, '--', ...files);
  const additions: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && line.startsWith('+')) additions.push(line.slice(1));
  }
  return {
    paths, added: additions,
    lines: counts.reduce((sum, count) => {
      const [added, deleted] = count.split('\t');
      return sum + (added === '-' || deleted === '-' ? Infinity : Number(added) + Number(deleted));
    }, 0),
    unsafeMode: /^(?:old mode |new mode |deleted file mode |new file mode (?!100644$))/m.test(patch),
  };
}

export function guardFinalDiff(paths: string[], diff: (file: string) => Diff, source: string, witness: string): Check[] {
  if (paths.some(file => file !== source && file !== witness)) {
    return [{ name: 'diff scope', ok: false, detail: 'Final diff contains an unexpected file' }];
  }
  const checks: Check[] = [];
  if (paths.includes(source)) checks.push(guard(diff(source), 'fix', source, witness));
  if (paths.includes(witness)) checks.push(guard(diff(witness), 'pin', witness, witness));
  return checks;
}

export function guard(diff: Diff, stage: 'pin' | 'fix', allowed: string, witness: string): Check {
  let detail = `${stage} diff allowed (${diff.lines} changed lines)`;
  if (!diff.paths.length) detail = 'No expected diff';
  else if (diff.paths.some(path => configuration.test(path))) detail = 'Diff changes protected configuration';
  else if (stage === 'fix' && diff.paths.some(path => path === witness || /^tests\/alibi-.*\.test\.ts$/.test(path))) detail = 'Fix changes a witness';
  else if (diff.paths.some(path => path !== allowed)) detail = `${stage} changes files outside ${allowed}`;
  else if (diff.unsafeMode) detail = 'Diff contains a file mode change';
  else if (diff.added.some(line => suppression.test(line))) detail = 'Diff adds a suppression or test selector';
  else if (!(diff.lines <= 200)) detail = 'Diff exceeds 200 changed lines or is binary';
  return { name: `${stage} diff guard`, ok: detail.startsWith(`${stage} diff allowed`), detail };
}
