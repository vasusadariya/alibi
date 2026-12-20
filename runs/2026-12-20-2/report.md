# Review the two pending changes

**Merged:** 2 · **Dropped:** 1 · **Open issues:** 120 before / 119 after · main was not changed

**Needs you:** [Review the draft](https://github.com/vasusadariya/radar/pull/56)

Two pull requests require manual validation before integration proceeds. Each change carries high risk following the recent recheck stage.

### Review first
- [PR #53](https://github.com/vasusadariya/radar/pull/53) — Changed logic in parseAgeHours; 1 of 8 deliberate breaks survived; high planner risk; 31 changed lines. This modification involves significant logic updates that require careful scrutiny.
- [PR #55](https://github.com/vasusadariya/radar/pull/55) — Changed logic in checkReplies; 1 of 8 deliberate breaks survived; high planner risk; 3 changed lines. The change impacts reply validation logic despite the limited line count.

## Fixes by kind
### Complex functions (S3776)
- src/pipeline/replies.ts — checkReplies (AaKTgutwzAHrD9iMz-jq) — [PR #55](https://github.com/vasusadariya/radar/pull/55) — The tests caught 7 of 8 deliberate breaks; closure unconfirmed: AaKTgutwzAHrD9iMz-jq

### Regular expression matching with exec (S6594)
- src/lib/capture.ts — parseAgeHours (AaKTguuHzAHrD9iMz-j2) — [PR #53](https://github.com/vasusadariya/radar/pull/53) — The tests caught 7 of 8 deliberate breaks


## Dropped, blocked or carried over
### Quality gate failed
Next: Review the exact analysis and its failing conditions before retrying.

- **Dropped:** src/lib/capture.ts — AaKTguuHzAHrD9iMz-j6 — Exact analysis gate: ERROR

- **Never started:** 46 jobs

## Skipped issues
- Fewer than 3 possible mutants — 2 issues
- No matching TypeScript function — 5 issues
- Only .ts source files are supported in v1 — 44 issues

## Timeline
- 2026-12-20-2 · Stop: Job limit reached
- Planner order: model ratings (49 model, 0 fallback)
- Start: Dec 20, 2026, 6:21 PM IST; end: 6:50 PM IST
- Total: 0h 28m 45s; working: 0h 28m 10s; idle: 0h 0m 0s; outage wait: 0h 0m 0s; paused: 0h 0m 35s; machine asleep or suspended: 0h 0m 0s
- Jobs started: 3; merged: 2; Tirion launches: 10; recorded Tirion tokens: 1032233; Tirion model: gemini-3.5-flash-lite
- Battery time: 0h 0m 0s; Crashes: 0; recoveries: 3; outage waits: 0

## Check it yourself
- Read the exact SonarQube analysis and proof in each job PR, or inspect the ledger and `runs/2026-12-20-2/run.jsonl`.
- Preview from the ledger: `npm run report -- 2026-12-20-2`.
- Opening prose: Reporter model.
