# Prompts for Tirion

Run these in order from `~/nightshift/alibi`, one per session. Read the diff, run the tests, then commit yourself before starting the next one. Screen-record a little of each session for the demo video.

## 0. Prove the risky parts

Done on 18 Dec. Results are in `docs/notes.md`.

## 1. One item, end to end

```text
Read SPEC.md and docs/notes.md fully. SPEC.md has changed since your experiments, so follow the new version. Plan first, show me the plan, and wait for my approval before editing.

Build slice 1: one SonarQube issue, from start to merged PR.

Include
- Project setup, config, ledger, run log, git and GitHub helpers, Tirion runner, mutation check, diff guard, and SonarQube client.
- The one-item Omega workflow from SPEC.md section 3, saved with SqliteWorkflowRunStore and createWorkflowCheckpointer.
- `npm run issues`: create or reuse tonight's night branch, scan it, and list its open issues with key, rule, file, line, function, number of possible mutants, and whether v1 can handle each one.
- `npm run item -- <issueKey>`: take that one issue through every step, printing each step as it happens. If it is stopped and run again, it continues from the ledger.
- For now, build the PlanItem from the issue itself and write rejection messages from the failed checks. The Planner and the model-written explanations come in slice 2.

Tests, using node:test with fakes for Tirion, GitHub and SonarQube
- A gate error, timeout or "not computed" never merges.
- A changed witness file is rejected.
- Tirion exiting 0 with no diff counts as a failed attempt.
- A database that is not on localhost stops the program.
- An item already merged, dropped or skipped is never run again.
- Each diff guard rule rejects a bad diff.
- The mutation check catches a weak test and passes a strong one.

Rules
- Keep files small and functions simple. This repo must pass its own SonarQube quality gate.
- Never print, log or save SONAR_TOKEN.
- Do not run `npm run issues` or `npm run item` for real. I will run them from a normal terminal. You may run the unit tests, the typecheck and the build.
- Do not commit, push, merge, or change TARGET_REPO.

When finished, run the tests and typecheck, then tell me exactly what to run, what I should see, and anything in SPEC.md you could not follow.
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
