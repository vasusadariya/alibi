# Alibi: build spec

**Every fix needs an alibi.** Alibi is a crew of agents that pays down SonarQube issues overnight. Before a fix can merge, the crew must prove two things: SonarQube's quality gate passes, and the code still does what it did before.

This file is the source of truth. Tirion writes the code from it. If something here turns out to be wrong, change this file first, then the code.

## 1. Rules that never bend

1. Every change to a target repo, tests included, is written by Tirion. Alibi's own code never edits target source, except for temporary mutants in a throwaway worktree that are never committed.
2. Nothing merges unless SonarQube's quality gate returns `OK` for that exact commit. An error, a timeout or "not computed" counts as a fail.
3. Pass or fail is decided by code, never by a model. Models plan, explain and write the report.
4. The crew never pushes to or merges into `main`. It merges into a night branch. A person merges that in the morning.
5. Run logs are append-only and are never edited.
6. Tests run only against a local database. Refuse to start if the database host is not `localhost` or `127.0.0.1`, because the target's tests truncate tables. Read `TEST_DATABASE_URL`, check its host, then pass it to child processes as both `DATABASE_URL` and `DIRECT_URL`. Ignore any inherited value of those two. Also refuse to start if the target checkout contains `.env.local` or `.env.test`, because Radar's tests load those files by themselves.
7. Secrets come from environment variables. They never reach Tirion, the logs or git.
8. Tests share one database. Run only one test process at a time, including during mutation checks and across Alibi commands.

## 2. The crew

| Agent | Runs on | Its one job | Hands over |
|---|---|---|---|
| Planner | Omega agent (model) | Orders tonight's issues by value and risk, and says what to preserve | `PlanItem[]` |
| Fixer | Tirion, as an Omega subagent | Writes the witness test, then the fix | A diff |
| Verifier | Omega tools (code), plus a model for wording | Runs every check, and explains a rejection so the Fixer can act on it | `Verdict` |
| Reporter | Omega agent (model) | Suggests opening prose and review priorities after the night finishes | Validated JSON or fixed text |

Validate every handoff against a schema, save it in the ledger and write it to the run log. Reject a plan that names an issue that does not exist.

```ts
// itemId is a short hash of rule + file + lexical function identity, stable across nights.
// A job groups all open issues with that identity; lines locate findings, not functions.
type Finding  = { key: string; rule: string; file: string; line: number; message: string };
type PlanItem = { itemId: string; findings: Finding[]; rule: string; file: string;
                  functionId: string; functionName: string; risk: "low" | "medium" | "high"; preserve: string };
type Check    = { name: string; ok: boolean; detail: string };
type Verdict  = { itemId: string; stage: "witness" | "fix" | "gate"; ok: boolean;
                  checks: Check[]; explanation: string };
```

## 3. One item, start to finish

Each job is one Omega workflow run keyed by run date plus item ID. The Planner and rejection-only Verifier use Omega agent steps. The Planner receives at most 15 jobs per batch with findings, mutant counts and capped flagged-function excerpts, not whole files. It rates value and risk (low, medium or high) and provides a preservation note per job. Accept plain or Markdown-fenced JSON; reject unknown IDs and invalid or duplicate entries without discarding valid entries. After two bad or failed attempts, default only unrated jobs. Sort all batches together by descending value, ascending risk, then job ID. Log the final order, ratings and their origins; report model, fallback or mixed. Verifier advice is optional and never replaces the raw redacted evidence or decides the verdict. Before the first item, run the full test suite and typecheck on the night branch. If either fails, stop and report a baseline failure, not an item rejection.

Put Alibi's worktrees in `WORKTREE_DIR`, a folder next to `TARGET_REPO`, outside both repositories. Symlink the target checkout's `node_modules` into each worktree, including the throwaway mutant worktree. Radar ignores this link.

1. **prepare**: create a worktree on branch `alibi/<date>-<itemId>` (append exactly `-retry` for a second pass) from the current night branch. The night branch is named `branch-night-<date>`; section 6 explains why that name matters.
2. **pin**: Tirion writes a witness test in `tests/alibi-<itemId>.test.ts` that records current behaviour. Keep it directly in `tests/`, because Radar's test command does not look in subfolders. Skip this if existing tests already pass step 3.
3. **prove**: the Verifier checks the witness. Run the target typecheck for a new or revised witness and send failures to `pin` before proceeding:
   - it passes 3 times in a row on the old code, with coverage hits inside the flagged function in its real file; use the existing test run's coverage when no witness is needed. Import the real module, exercise private functions through exported callers, and reject copied implementations. Type-only jobs are exempt.
   - it fails when the code is broken on purpose: make up to 8 mutants inside the flagged function, need at least 3, and the tests must catch at least 80%
4. **fix**: Tirion fixes the issue without touching the witness.
5. **recheck**: the witness file's hash is unchanged, the full test suite and typecheck pass, the mutation check still passes, and the diff guard passes (section 4). Report each guard once. A compiler diagnostic in this job's witness returns to `pin` within the existing rework limit; re-prove the witness against old code before redoing the fix.
6. **gate**: commit, push, open a **draft** PR into the night branch, scan it, and read the gate.
7. **merge**: if the gate is `OK`, remove any `alibi-rejected` label, mark the PR ready and squash-merge it into the night branch with `gh pr merge --squash --match-head-commit <sha>`, where `<sha>` is the scanned commit. If the head moved, stop without merging or spending a rework. Leave exact gate failures as drafts labelled `alibi-rejected`.
8. **close**: record the result and remove the worktree.

A code rejection at `prove`, `recheck` or `gate` goes back to Tirion with the Verifier's evidence, at most 2 times per item. Include failing test names and errors, compiler diagnostics, or the failed gate conditions and new PR issues (rule, file, line and message), as applicable. Redact secrets and local paths before passing the evidence to Tirion, and keep it under 3,000 characters. Persist the rework count in the ledger so a restart cannot reset it. After that the item is dropped with its reason. **A dropped item is a normal result and always appears in the report.**

Invalid push or branch-deletion refs are programming errors, not outages. Stop the job immediately with the reason, without backoff or a rework. If the merge already succeeded, keep it recorded as merged and log the cleanup failure. Network, Git push, GitHub and SonarQube API failures, scan timeouts and inconclusive gate results stop merge authorization but do not reject the code or spend a rework. In a night, retry the same operation after 1 minute, then every 5 minutes until the window ends. Log every wait and its reason. After the first three retries, probe GitHub or SonarQube independently. When a wait overruns its plan by more than two minutes, record a `machine asleep or suspended` event with start and end, and retry immediately on wake if still within the window. If healthy, close the affected job as blocked and continue; if unhealthy, keep retrying. A moved or externally closed PR drops only that job. Outages and blocked jobs do not count toward the dropped-job streak. Reconcile GitHub state before retrying a merge whose response was lost.

### Mutants
Use the TypeScript compiler API to find the function containing the issue, then apply one change at a time: swap `===`/`!==`, `&&`/`||`, `<`/`>=`, `>`/`<=`, and negate `if` and ternary conditions. Spread the picks across the selected functions. A test timeout counts as caught. List survivors in the log. For the post-fix recheck, use the original function (matched without absolute line numbers) plus the functions added or changed in the flagged file. If fewer than three mutants remain, log that mutation recheck was skipped and rely on the unchanged witness and passing full suite. The initial proof still requires at least three mutants.

### What to skip
In v1, skip `.tsx` files, test files, generated files, and functions that yield fewer than 3 mutants. Record each skip with its reason.

### Live-trial follow-up

- Before a night begins, validate the absolute executable `TIRION_BINARY`, `ALIBI_MODEL` and its provider key, GitHub sign-in, the SonarQube token, and connectivity to the validated local test database. Fail before launching a worker.
- After a push, allow 60 seconds for the PR to show the expected commit. Earlier pushed job commits mean propagation is pending. An unknown SHA or a closed PR stops the job; a propagation timeout blocks it without spending a code rework. Squash with an explicit rule/name title and proof body, keeping the exact-head guard.
- The Planner gives a one-sentence preservation note naming inputs and outputs. Use Omega structured output when supported, validate the final plan strictly, and tell attempt two why attempt one failed. Log redacted model errors. The Verifier is told which file may change and what its stage's failures mean. For permission refusals, give fixed file-tool-only advice without a model call.
- A gate rejection for `new_coverage` alone returns to the witness step with uncovered-line evidence. Re-prove the extended witness against old code, then redo fix, verification and gate while preserving the PR branch history and rework limit.
- Allowlisted type-only rules (initially `typescript:S6759`) group `.ts` and `.tsx` findings by rule and file. They need byte-identical emitted JavaScript before and after, passing suite and typecheck, and an exact-commit passing gate, but no mutants. Drop immediately if emit differs. Record the proof in the PR, squash body and report.
- Also mutate binary `+`/`-`, numeric literals by one, booleans, eligible calls in method chains, and returned expressions to `null` or an empty string. The existing count and catch thresholds still apply.
- After a test timeout, wait up to 30 seconds for its process group to exit. Do not start another test while it remains alive; failure to drain is a failed job check, not a worker crash or a caught mutant.
- List dropped jobs with short reasons, log full evidence, and count never-started queued jobs rather than listing them individually.

## 4. Diff guard

Reject the change if any of these is true:
- **pin** changes anything except the witness file
- **fix** changes anything except the flagged file, or touches a witness
- it adds `NOSONAR`, `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `.skip` or `.only`
- it changes `package.json`, a lockfile, CI config or SonarQube config
- the source fix or the witness exceeds 200 changed lines, checked independently (no combined limit)

## 5. Calling Tirion

Run it through Omega's `SubagentSupervisor` with a `createShellSubagentProfile` and a `LocalSandbox` whose root is the item's worktree and whose `inheritEnv` is `false`. The guarded command uses Tirion’s stdin prompt mode (see `docs/notes.md` for the original experiment):

```
tirion --prompt - --mode build --access workspace --prompt-permission-mode fail-on-ask --format jsonl --result-file <private-receipt> --timeout 300 --ephemeral
```

- The guard receives the full task on stdin and uses `--prompt -` to make those bytes the prompt, not a supplement to a generic prompt. It builds the fixed Tirion options itself. It derives `.alibi` relative to its own module, and registers its process group with an atomic link, without opening the ledger. Only the crew-lock owner reclaims stale links.
- **Exit `0` is not proof of work.** Always check that the expected files changed and pass the diff guard. No diff counts as a failed attempt.
- Save `outcome`, `exit_code`, `session_id`, `effective_model`, `tools`, `permissions` and `usage` from the JSON in the ledger.
- Exit `75` or an explicit outage classification pauses and retries. Do not infer service health from stderr. For other unsuccessful exits, probe with a short read-only Tirion prompt; a healthy probe makes the original result an unsuccessful job attempt. A timeout or permission refusal is always an unsuccessful job attempt, not a night stop. Stop an orphaned Tirion process before reusing its worktree.
- Tell Tirion to read only inside its worktree, never open `node_modules`, and not commit, push, or open PRs. When available, record the refused tool and a safe path summary only, not tool arguments, raw diagnostics or secrets. Do not widen permissions.
- Start the crew from a normal terminal, never from inside a Tirion session. Tirion's sandbox stops a child Tirion from creating its own files.
- `inheritEnv: false` hides environment variables. It does **not** stop a child from reading files on this machine, so never store a secret in a file inside a repo.
- Vortex is **not** available on this SonarQube organisation, so do not depend on it. The gate in section 6 replaces it.

## 6. SonarQube gate

- The target project uses scanner-based analysis. Automatic Analysis is **off** for it.
- **Name the night branch `branch-night-<date>`.** SonarQube treats names matching `(branch|release)-.*` as long-lived, which means it tracks every issue on the branch. Any other name is short-lived and reports only new issues, so we could never confirm that an old issue was closed. The type is fixed at the first scan. After that scan, check through the API that the type is `LONG`, and stop if it is not.
- Scan the night branch when it is created and after every merge, so each PR is compared with fresh results. Do not set `sonar.qualitygate.wait` on night branch scans; their gate may be "not computed". Use that setting only for PR scans, whose gates decide merges.
- Take tonight's issues from the **night branch** scan, not from `main`, so that issue keys match later.
- Install `@sonar/scan` 5.1.0 as a dev dependency. Its executable is `sonar-scanner-npm`.
- Scan each PR with `sonar.pullrequest.key`, `sonar.pullrequest.branch`, `sonar.pullrequest.base` and `sonar.qualitygate.wait=true`.
- Create coverage in the item's own worktree with Node's test runner (`--experimental-test-coverage` and the `lcov` reporter) and pass it through `sonar.javascript.lcov.reportPaths`.
- The scanned checkout must be clean, and its HEAD must equal the PR's head commit on GitHub.
- Read the gate by **analysis ID**: take the compute task from the scanner's report file, wait for `SUCCESS`, then ask for that analysis. Do not read "the latest result". Require agreement between the scanner and API: only a confirmed `OK` authorizes merge, and only a confirmed `ERROR` for that exact commit rejects the code. A disagreement or uncomputed gate is a service failure.
- Title the PR with the rule and function name. Include the SonarQube message, file and line, what was preserved, witness result, checks run, rework count, and links to the issue and exact analysis once available. Credit Tirion for writing it and Alibi for checking it. Update the body as results become available.
- After a merge, rescan the night branch once and verify closure of every issue key in the job. Report any unconfirmed keys. Delete the merged job's remote branch only if it still points to the merged head. Use GitHub REST for PR title/body and label edits.

The built-in "Sonar way" gate requires 80% coverage on new code once a change reaches 20 new lines. The witness test is what earns that.

## 7. State and recovery

Two SQLite files in `.alibi/`, which is git-ignored:
- `omega.sqlite`: Omega's checkpoints, using `SqliteWorkflowRunStore` and `createWorkflowCheckpointer`
- `ledger.sqlite`: our record of items, attempts, handoffs and side effects

Item states: `queued → claimed → witnessed → fixed → gated → merged`, or `dropped`, or `skipped`.

Persist the run ID, deadline, queue, and current job in the ledger. After a finished run allocate `<date>-2`, then `<date>-3`, etc. Job keys, branches, reports and logs use this run ID in place of `<date>`. A resume after midnight uses the original branch while that night remains in its window. Key jobs by date plus item ID: terminal jobs may be open again on a later night. Keep the Slice 1 row readable without replaying it. Enable Omega's durable tool journal where supported; the ledger remains authoritative.

Facts about Omega 1.5.0, checked by killing a small test workflow:
- Calling `runWorkflow` again with the same `threadId` resumes a killed run. Finished steps do not run again.
- **The step that was running does run again**, so every step must be safe to repeat.
- **Calling it on a thread that already finished starts the whole item over.** Always check the ledger first, and never call it for a `merged`, `dropped` or `skipped` item.
- Two processes must not run the same thread. Hold a lock file containing the PID, and take over only if that process is dead.

Make each side effect safe to repeat:

| Effect | Look first | Then |
|---|---|---|
| Worktree and branch | Does the job branch exist (with `-retry` on the second pass)? | Reset it to the last recorded commit, or create it |
| Tirion edit | Is there a recorded commit for this stage? | Skip, or reset the worktree and redo it |
| Push | Does the remote already have this commit? | Skip, or push |
| PR | `gh pr list --head <job-branch> --state all` | Reuse, or create |
| Merge | Is the PR already `MERGED`? | Reconcile the merged PR into the ledger without another merge, or merge the exact gated head |
| Report | Does tonight's report exist? | Write a temp file and rename it over the old one |

Write the intent to the ledger before each effect and the result after it.

## 8. The night

- `npm run night` starts a supervisor, which runs the crew and restarts it after a crash with backoff, up to 10 times.
- On macOS, refuse to start on battery, remind the user to keep the lid open, and wrap the supervisor in `caffeinate -i -s`. Check power at each rescan and between jobs; log battery transitions with charge and report them. A launchd job can start it on a schedule.
- `npm run night -- --hours N --max-items N` optionally overrides the default 6.5-hour window and 80-job cap for a new night. Resume the saved queue. Plan initially and again only for newly discovered eligible jobs; retain the saved order of existing jobs. Before claiming each job, refresh its current findings, source and mutants. Mark vanished queued jobs `resolved by another fix`.
- Rescan after each job, then refresh the queue. When there is no work on the configured target, log `idle` and rescan every 15 minutes. Start no new job after the deadline; give the current job at most 30 additional minutes, stopping at a safe step. Do not start further outage retries after the deadline.
- When no new jobs remain, give each eligible dropped job at most one second pass per night. A second pass gets its own allowance of up to two code reworks, the same as the first pass. Save the original reason and keep showing it to Tirion until there is new rejection evidence. Start the second pass clean from the current night branch with a distinct workflow identity, `-retry` branch and PR; leave the original PR untouched. Reconcile retry effects before repeating them after a crash.
- On a later date, finalize an expired older night first. Reconcile known merges, close remaining unfinished jobs as `carried over`, and write the old report before starting the new night.
- `npm run night -- --every N` leaves at least N minutes between job starts (at most 120), so a free model's daily limit lasts the night. The wait counts as idle, survives a restart, and is shown in the log and report.
- Before a new night, Tirion must answer one short read-only prompt; otherwise nothing starts and its own reason is shown. A resumed night skips this and uses its outage waits. Tirion failures keep its error text, cleaned of secrets and capped at 300 characters. The report names the Tirion model used.
- Brakes, all in config: 80 jobs, 200 Tirion launches, 300 seconds per Tirion run, a baseline recheck after five consecutive dropped jobs with the same cause (stop if it fails; otherwise log success, reset the streak and continue), and `.alibi/STOP`. Brakes stop at safe boundaries and still write the report. The job cap limits new claims, not completion of the current job.

## 9. Logs and Morning Report

`runs/<date>/run.jsonl`, one line per event:

```json
{"ts":"2026-12-20T18:42:07.113Z","run":"2026-12-20","pid":4211,"item":"a1b2","agent":"verifier","event":"check","name":"mutants","ok":true,"detail":"7 of 8 caught","ms":41210}
```

Log every step start and end, handoff, retry, gate result, restart, resume and brake. Redact anything that looks like a token. Keep `runs/` eligible for submission as evidence; do not git-ignore it.

`runs/<date>/report.md` opens with the headline, merged and dropped counts, open issues before and after, confirmation that main was not changed only if verified, **Needs you** with the night draft link, summary, and up to three review priorities. Share this opening with the draft PR. Follow it with fixes grouped by kind (file, PR and proof), drops grouped by reason with code-written next steps, a timeline (working, idle, outage, asleep, battery, crashes and recoveries), and verification instructions. Collapse long lists with `<details>` and use the filename for anonymous functions.

Code ranks merged PRs with links: logic before type-only, then more deliberate breaks survived, higher planner risk, and larger recorded diff. Use the first three with code-written reasons in the fallback and give Reporter only the first six to choose from. The fallback headline gives the merged and dropped counts, and its summary calls out early stops, outages and crashes. Use readable rule names (or the recorded SonarQube message) followed by the rule ID; put all type-only fixes in one counted group after logic fixes. Show report times in the viewer's local time zone, with dates when the local day changes; do not print ISO timestamps in the report.

Atomically write the complete fixed-text report and open or reuse the night-to-`main` draft before calling Reporter; never merge that draft. Reporter gets ledger facts and at most 60 seconds total. It returns only a JSON headline, a summary of two to four sentences, and up to three known PR references with one sentence each. Reject prose containing digits or claiming success if nothing merged. Retry once, then use fixed text. Persist the validated handoff and origin before publishing; reuse it on restart and reconcile the draft body before editing. Code owns all numbers, links, results and proofs. Log the handoff and identify the prose origin in the report. Reporter failures cannot prevent finalization.

Never rewrite historical runs to upgrade their layout. `npm run report -- <runId>` previews the new layout from the ledger on stdout with fixed text and no model or GitHub calls. Preserve the existing `finish` missing-draft recovery and recorded times, without writing to `run.jsonl`. Redact `GEMINI_API_KEY` and never pass it to Tirion. Send the report to Discord if `DISCORD_WEBHOOK_URL` is set.

## 10. Project setup

- TypeScript on Node 22.18 or later, tests with `node:test`, MIT licence
- `@future-agi/omega-core` pinned to 1.5.0. Add `@future-agi/omega-sdk` or `@future-agi/omega-memory` only if the code uses them. **Never install the `@omega` scope.** Omega's examples import `@omega/core`; use `@future-agi/omega-core` instead.

| Variable | Use |
|---|---|
| `TARGET_REPO` | Path to the target checkout |
| `WORKTREE_DIR` | Folder next to `TARGET_REPO` for Alibi's worktrees (default: `alibi-worktrees`) |
| `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY` | SonarQube Cloud |
| `TIRION_BINARY` | Trusted absolute path to the installed Tirion executable; Alibi does not look it up on `PATH` |
| `ALIBI_MODEL` | Omega model as `vendor:model`, plus that vendor's key variable |
| `TEST_DATABASE_URL` | Local throwaway Postgres only; night preflight uses the `psql` client on `PATH` |
| `DISCORD_WEBHOOK_URL` | Optional |

`npm run watch` follows the current run log in readable form without writing state or controlling the worker. It is safe to close.

Commands: `npm run issues`, `npm run item -- <issueKey>`, `npm run night`, `npm run status`, `npm run report`, `npm run finish -- <runId>`, `npm run drill`.

Suggested files: `src/cli.ts`, `config.ts`, `ledger.ts`, `log.ts`, `git.ts`, `sonar.ts`, `tirion.ts`, `mutate.ts`, `guard.ts`, `workflow.ts`, `supervisor.ts`, and `crew/planner.ts`, `crew/verifier.ts`, `crew/reporter.ts`.

## 11. Pull-the-plug drill

`npm run drill -- --hours 1 --max-items 3` refuses an unfinished night, then starts the normal night command. Trigger once per point from saved ledger events: a running Tirion edit, a running SonarQube gate, and saved merge intent. Verify ownership, start time and command line for the launched supervisor, worker group and registered Tirion/test groups; send `SIGKILL` to the supervisor first and the rest immediately after. Never signal by process name. Confirm exit, observe GitHub merge state before the merge-point restart, then wait a few seconds and resume using the normal command. On failure or Ctrl-C print `npm run night` for recovery.

The Tirion intent is saved before its wrapper starts and takes a lock. If a checkpoint finds a detached process that is not registered yet, or the process list changes between the two scans, send no signal and look again. Fail if that lasts 15 seconds. Shutdown after a failure retries for the same 15 seconds; if it still cannot verify the processes, report the supervisor PID and `touch .alibi/STOP`.

Write only `runs/drill/<runId>.md` from the drill itself. Record kill time, interrupted activity, recovery duration, and missing points as `not reached`. Audit at most one PR per job branch, exactly one squash commit per merged PR, terminal jobs, unchanged main, and no replay of a step saved as finished. Show any replay of interrupted steps separately. Do not write to `run.jsonl` from the drill.

## 12. Done means

- [ ] One item goes from issue to merged PR with no help
- [ ] A failing gate blocks a merge, shown in a real run
- [ ] The drill passes at all three points
- [ ] A 6-hour untouched run has a complete log and report
- [ ] `alibi` itself passes its own quality gate, with real tests
- [ ] A new user can set it up from the README
