# Alibi

**Every fix needs an alibi.** Alibi is an agent crew that pays down SonarQube issues while you sleep. Before any fix can merge, the crew has to prove two things: SonarQube's quality gate passes on that exact commit, and the code still does exactly what it did before.

Built for **Night Shift** (WeMakeDevs × Sonar × Future AGI, Dec 17–23, 2026). The crew runs on Omega (Future AGI), Tirion is its Fixer, and SonarQube Cloud is the judge.

- **Target repo:** [vasusadariya/radar](https://github.com/vasusadariya/radar), a real TypeScript app with 120 open SonarQube issues at the start of the official run
- **Official run:** [`runs/2026-12-21`](runs/2026-12-21/report.md): 6 h 30 m unattended, 20 jobs, 4 merged, 16 refused by the checks, 0 crashes
- **Pull-the-plug drill:** [`runs/drill/2026-12-20-2.md`](runs/drill/2026-12-20-2.md): killed at 3 points, 9 of 9 checks pass. The drill recorded in the video is [`runs/drill/2026-12-23-2.md`](runs/drill/2026-12-23-2.md).
- **Morning Report:** [`runs/2026-12-21/report.md`](runs/2026-12-21/report.md): what merged, what was refused and why, and what needs you
- **Demo video:** https://youtu.be/khAP7YmopK0

---

## Why it is safe to leave running

A team leaves a bot running overnight only if it cannot do damage. Alibi's limits are in code, not in prompts:

| Rule | How it is enforced |
|---|---|
| **Never touches `main`** | Every fix merges into a night branch `branch-night-<date>`. A person merges that branch in the morning. |
| **Never merges red** | A fix merges only if SonarQube returns `OK` for the exact scanned commit. Error, timeout or "not computed" all count as a fail. The merge uses `--match-head-commit`, so a moved head blocks it. |
| **Code decides, models advise** | Pass or fail is decided by code: tests, typecheck, mutation score, diff guard and the gate. Models plan, explain rejections and write the report prose. |
| **Behaviour is pinned first** | Before any fix, Tirion writes a *witness test* that records current behaviour. The witness must pass 3 times on the old code, hit the flagged function in its real file, and catch at least 80% of up to 8 deliberate breaks (mutants). |
| **Scope guard** | The witness step may only touch its own test file. The fix may not touch the witness. Tirion may not move `HEAD`, and diffs are size-capped. |
| **Hard limits** | Default 6.5 h window, max 80 jobs, 200 Tirion launches, 5 minutes per edit, 2 reworks per job, 20-minute job spacing (optional). |
| **Survives a pulled plug** | Every step is saved in Omega's SQLite ledger before it runs. On restart, finished steps are never repeated, and a lost merge response is reconciled against GitHub before retrying. |
| **Refuses unsafe starts** | Won't start on battery (macOS), with a non-local test database, or with `.env.local` / `.env.test` in the target checkout. |
| **No secrets leak** | Secrets come only from environment variables, never reach Tirion, and are redacted from every log line. |
| **Logs are append-only** | `runs/<runId>/run.jsonl` is written once and never edited. Every log in this repo is the real output. |

## How it works

**Omega runs the crew and keeps the work going, even through a pulled plug. Every code change is handed to Tirion, and nothing merges until SonarQube's quality gate passes on that exact commit.**

```mermaid
flowchart LR
  S[(SonarQube Cloud)] -->|open issues| P[Planner<br/>Omega agent]
  P -->|rated jobs| J{{one job}}
  J --> PIN[pin<br/>Tirion writes witness test]
  PIN --> PROVE[prove<br/>Verifier: 3 passes, coverage, mutants]
  PROVE -->|weak| PIN
  PROVE --> FIX[fix<br/>Tirion fixes the issue]
  FIX --> RE[recheck<br/>tests, typecheck, mutants, diff guard]
  RE -->|fail| FIX
  RE --> GATE[gate<br/>draft PR, SonarQube scan]
  GATE -->|gate fails: exact findings| FIX
  GATE -->|OK| M[merge into night branch]
  M --> R[Reporter<br/>Omega agent: Morning Report]
```

| Agent | Runs on | Job |
|---|---|---|
| **Planner** | Omega agent | Rates each job's value and risk, and says what behaviour to preserve. The order is then sorted by code. |
| **Fixer** | Tirion CLI, launched as an Omega subagent | Writes the witness test, then the fix. Headless: `--mode build --access workspace --prompt-permission-mode fail-on-ask`. |
| **Verifier** | Omega tools (code), plus a model for wording | Runs every check and turns a rejection into evidence Tirion can act on (failing test names, compiler errors, gate conditions, new SonarQube findings). |
| **Reporter** | Omega agent | Writes the Morning Report's opening and review priorities, from facts the code computed. |

Each job is one Omega workflow keyed by run date and item, checkpointed after every step. A rejection goes back to Tirion with the evidence, at most twice. After that the job is dropped with its reason. **A dropped job is a normal result and always appears in the report.**

### Tirion and SonarQube checking each other

This is the part we're proudest of. It happened twice, unattended, in the official run:

| Job | What happened |
|---|---|
| `03723e65` (2:24–2:29 PM) | Tirion fixed the issue and every local check passed. **SonarQube's gate failed the draft PR**: the fix added a nested ternary (S3358, `src/lib/capture.ts:51`). The crew sent that exact finding back to Tirion, it reworked the fix, the gate passed, and the PR merged. |
| `a676b4a4` (4:24–4:31 PM) | Same pattern. The fix introduced S7723 (`src/lib/capture.ts:48`), the gate failed with maintainability C, Tirion reworked it, the gate passed, and the PR merged. |

The same rule applied to this repo. When SonarQube's new "LLM-supplied CLI arguments" checks turned Alibi's own `main` gate red, Tirion fixed it in [PR #9](https://github.com/vasusadariya/alibi/pull/9): run IDs are now validated before they reach a file path, and the superseded day-1 experiment scripts were removed.

## Results

All numbers come from the committed reports. Nothing was edited.

| Run | Fixer model | Length | Jobs | Merged | Notes |
|---|---|---|---|---|---|
| [`2026-12-18-4`](runs/2026-12-18-4/report.md) | `gpt-6.2-sol` | 12 h 16 m | 48 | **34** | The Mac's battery died around 1 AM, so 8 h 9 m was spent waiting out the lost network. This is why Alibi now refuses to start on battery. |
| [`2026-12-20-2`](runs/2026-12-20-2/report.md) | `gemini-3.5-flash-lite` | 29 m | 3 | 2 | Trial run on the free model. |
| [`drill/2026-12-20-2`](runs/drill/2026-12-20-2.md) | `gemini-3.5-flash-lite` | — | 3 | 2 | Killed during a Tirion edit, a SonarQube gate and a saved merge intent. Each recovered in about 6 s. 9 of 9 audit checks pass. |
| **[`2026-12-21`](runs/2026-12-21/report.md) (official)** | `gemini-3.5-flash-lite` | **6 h 30 m** | **20** | **4** | 0 crashes, 0 minutes on battery or asleep, 2 gate catches reworked. Radar's open issues went from 120 to 117. |
| [`drill/2026-12-22`](runs/drill/2026-12-22.md) | `gemini-3.5-flash-lite` | — | 1 | 0 | **The drill found a real bug.** After the kill, the restarted crew failed with `database is locked`. Fixed in [#11](https://github.com/vasusadariya/alibi/pull/11), with a test that fails without the fix. |
| [`drill/2026-12-23`](runs/drill/2026-12-23.md) | `gemini-3.5-flash-lite` | 17 m | 3 | 0 | After the fix: killed mid-edit, back in 6.2 s, and resumed the exact step with nothing repeated. All 3 jobs were dropped before the gate, so the gate and merge kill points were not reached. |
| [`drill/2026-12-23-2`](runs/drill/2026-12-23-2.md) (in the video) | `gemini-3.5-flash-lite` | 16 m | 3 | 0 | Recorded live: killed mid-edit, back in 6.4 s, exact step resumed, nothing repeated. As above, the jobs were dropped before the gate. |

**Why 34 merges one night and 4 the next?** Our paid model plan ended mid-week, so the official run used a free model (Gemini 3.5 Flash-Lite, 500 requests a day). It wrote much weaker witness tests. They edited source files, copied code instead of importing it, failed to typecheck, or missed deliberate breaks. **The checks refused every one of them.** That is the point: the crew's output depends on the model, but its safety doesn't.

After review, only the official run's night branch was merged into Radar's `main` ([radar#61](https://github.com/vasusadariya/radar/pull/61)). Night branches from earlier test runs were closed unmerged, because they were built on an older `main`. Both repos' `main` branches pass their SonarQube gate.

Shorter logs are committed as they are too: two refusals to start on battery, a drill that ended before its first kill point, and the clean shutdowns used to close interrupted nights.

## The Morning Report

Every night ends with a handover. Alibi's Reporter agent (Omega) writes the opening, and the code fills in every number, so the prose can't invent results. The report:

- opens with one line of totals: merged, dropped, open issues before and after, and whether `main` changed
- links the one thing that **needs you** (the night PR to review)
- lists the riskiest merges first, with their mutation scores
- shows every dropped or blocked job with its reason and the next step
- admits what went wrong, like a fix whose closure SonarQube couldn't confirm

→ [Read the official run's report](runs/2026-12-21/report.md). After review, that night's branch was merged into Radar as [radar#61](https://github.com/vasusadariya/radar/pull/61).

## Set up

**Needs:** macOS for now (the battery check uses `pmset`; on other systems Alibi refuses to start), Node 22.18 or later, the GitHub CLI signed in (`gh auth status`), a local throwaway Postgres with `psql` on your `PATH`, the Tirion CLI, a SonarQube Cloud project for the target repo, and an API key for one model vendor that Omega supports.

1. Clone and install:
   ```bash
   git clone https://github.com/vasusadariya/alibi && cd alibi
   npm ci
   npm test
   ```

2. Set the environment. Use your shell or a secrets manager, and never commit these:
   ```bash
   export TARGET_REPO=~/code/your-app          # target checkout; must have no .env.local or .env.test
   export TEST_DATABASE_URL=postgres://user:pass@localhost:5432/scratch   # local only; its tables get truncated
   export SONAR_ORG=your-org SONAR_PROJECT_KEY=your-org_your-app SONAR_TOKEN=...
   export TIRION_BINARY="$(command -v tirion)"  # trusted absolute path
   export ALIBI_MODEL=google:gemini-3.1-flash-lite GEMINI_API_KEY=...   # any Omega vendor:model plus its key
   # optional: WORKTREE_DIR (default: alibi-worktrees, next to TARGET_REPO)
   ```

3. Turn off Automatic Analysis for the target project in SonarQube Cloud. Alibi scans each night branch and PR itself, with coverage.

4. Look at tonight's work, then run a night:
   ```bash
   npm run issues                                         # what v1 can and can't handle
   npm run night -- --hours 6.5 --max-items 80 --every 20 # plugged in, lid open
   npm run watch                                          # follow the log in another terminal (safe to close)
   ```

5. In the morning, read `runs/<runId>/report.md`, review the night PR, and merge it yourself.

| Command | What it does |
|---|---|
| `npm run night` | Runs the crew until the window ends or a limit is hit. Rerun it after a crash, and it resumes. |
| `touch .alibi/STOP` | Stops cleanly at the next safe point |
| `npm run drill -- --hours 1 --max-items 3` | Pull-the-plug drill: kills the crew at 3 points and audits the recovery |
| `npm run report -- <runId>` | Preview the Morning Report from the ledger |
| `npm run finish -- <runId>` | Write the report and open the night PR if the night was cut short |
| `npm run item -- <issueKey>` | Take a single issue through every step |

## Limits (honest)

- **TypeScript only.** v1 handles issues inside `.ts` functions. 44 of Radar's 120 issues were skipped because they sit in other file types such as `.tsx`, plus 7 with no matching function or fewer than 3 possible mutants.
- **The result depends on the Fixer's model.** It's safe with a weak model, but it doesn't get much done (4 of 20 jobs on the free model, versus 34 of 48 on a paid one).
- **Witness tests aren't kept.** They prove each fix in its PR, but they aren't merged into the night branch, so the target's coverage doesn't grow (Radar: 65.3%). Keeping them is the next feature.
- **"Fixed" isn't always "closed".** One official-run merge (`cleanBody`, S5869) was behaviour-safe but didn't actually remove the finding. The report flags it as "closure unconfirmed", which is why open issues went from 120 to 117, not 116.
- **The two mutation numbers in the report measure different stages.** *Review first* shows the check after the fix, and *Fixes by kind* shows the original witness check.
- **One test database, one test process at a time.** That's deliberate, because Radar's tests truncate tables.

## Tools used

The hackathon asks every tool to be listed.

| Tool | Used for |
|---|---|
| **Tirion** (Sonar's coding agent, v0.5.0.983) | **Main build tool.** It wrote Alibi's code slice by slice from [`SPEC.md`](SPEC.md) (prompts in [`docs/tirion-prompts.md`](docs/tirion-prompts.md)). It is also the crew's Fixer. Models: `gpt-6.2-sol` (to Dec 19), then `gemini-3.5-flash-lite`, and `gemini-3.5-flash` for PR #9 after the daily limit ran out |
| **Omega** (`@future-agi/omega-core` 1.5.0) | Agent runtime: Planner, Verifier and Reporter agents, the Tirion subagent supervisor, workflow checkpoints and the SQLite ledger. Agent model via `ALIBI_MODEL` (`google:gemini-3.1-flash-lite`) |
| **SonarQube Cloud** | Issue source and quality gate for Radar (stricter "Sonar way comprehensive" profile), and for Alibi itself |
| **Claude** (Anthropic) | Design partner: wrote the spec, the Tirion prompts, reviews and this README, checked the rules, and verified merged fixes. It also wrote the code for two slices, the drill start-up race fix and job spacing ([#6](https://github.com/vasusadariya/alibi/pull/6), [#7](https://github.com/vasusadariya/alibi/pull/7)), when Tirion's paid model was unavailable. Noted in [`docs/notes.md`](docs/notes.md). |
| **Google Gemini API** (free tier) | Model behind Tirion after Dec 19 |
| GitHub CLI, Postgres 17, Node 22 | Plumbing |

## Licence

[MIT](LICENSE)
