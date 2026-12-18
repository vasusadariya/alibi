# Prompts for Tirion

Run these in order from `~/nightshift/alibi`, one per session. Read the diff, run the tests, then commit yourself before starting the next one. Screen-record a little of each session for the demo video.

## 0. Prove the risky parts (no product code yet)

```text
Read SPEC.md fully. Do not build the product yet. Run small experiments and record what you find in docs/notes.md, with the exact commands and output. Remove any tokens.

1. Run `tirion --help` and confirm every flag used in SPEC.md section 5. From a temporary git repo, run Tirion through Omega's SubagentSupervisor with inheritEnv false, and have it create one small file. Confirm it can still sign in to its model, and that SONAR_TOKEN is not visible to it.
2. In a throwaway branch of TARGET_REPO, create a night branch, scan it with @sonar/scan, open a draft PR into it with one harmless comment change, then scan that PR. Record whether the quality gate returns OK, ERROR or "not computed". If a PR into a night branch cannot be gated, try the same with main as the base, without merging, and tell me which works.
3. Run the target's full test suite with TEST_DATABASE_URL on localhost and RUN_DB_TESTS=1. Export lcov coverage and confirm SonarQube shows it.

Put experiment scripts in experiments/. Do not commit, push to main, or merge anything. Finish with a table: what worked, what failed, and what SPEC.md should change.
```

## 1. One item, end to end

```text
Read SPEC.md and docs/notes.md. Plan first and show me the plan before editing.

Build the project setup, config, ledger, run log, git helpers, Tirion runner, mutation check, diff guard, SonarQube client, and the one-item workflow from section 3. Take one issue key from the command line: `npm run item -- <issueKey>`. Use a fixed PlanItem for now instead of the Planner.

Write node:test tests for the ledger, mutation check, diff guard and gate decision, including: a timed-out gate is a fail, a changed witness is rejected, and a non-local database stops the program. Use fakes for Tirion, GitHub and SonarQube in tests. Do not commit.
```

## 2. The crew and the loop

```text
Read SPEC.md and docs/notes.md. Plan first.

Add the Planner and the Verifier's rejection messages as Omega agents with validated handoffs, then the night loop, brakes, lock file and supervisor from section 8. Every brake must still produce a report. Add tests for each brake, for a plan that names an unknown issue, and for the two-attempt rework limit. Do not commit.
```

## 3. Crash safety

```text
Read SPEC.md sections 7 and 11. Plan first.

Make every side effect in the section 7 table safe to repeat, then build `npm run drill`. Test a kill before and after each effect using fakes, then run the real drill on one item and save its output in runs/drill/. Fix what it finds. Never edit the output. Do not commit.
```

## 4. Morning Report

```text
Read SPEC.md section 9. Plan first.

Build the Reporter and `npm run report`. Code fills in every number and link from the ledger; the model writes only the summary and wording. Add a test that fails if the report contains a number that is not in the ledger. Add the optional Discord message. Then write the README: the chore and who it is for, a diagram of the agents and the gate, setup, how to run, schedule and stop it, how recovery works, honest limits, and every tool used (Tirion as the main tool, Claude for design and the spec). Leave a clearly marked placeholder where real run results will go. Do not commit.
```
