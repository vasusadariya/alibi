# Review the night branch

**Merged:** 4 · **Dropped:** 16 · **Open issues:** 120 before / 117 after · main was not changed

**Needs you:** [Review the draft](https://github.com/vasusadariya/radar/pull/61)

Four changes merged successfully during the night window. No outages or crashes occurred after processing these updates.

### Review first
- [PR #58](https://github.com/vasusadariya/radar/pull/58) — Changed logic in parseLikes; 0 of 8 deliberate breaks survived; medium planner risk; 9 changed lines. This change passed all tests successfully.
- [PR #59](https://github.com/vasusadariya/radar/pull/59) — Changed logic in parseLikes; 1 of 8 deliberate breaks survived; medium planner risk; 2 changed lines. The logic change presents a manageable level of risk.
- [PR #60](https://github.com/vasusadariya/radar/pull/60) — Changed logic in cleanBody; 1 of 8 deliberate breaks survived; medium planner risk; 2 changed lines. This update impacts a small number of lines.

## Fixes by kind
### Complex functions (S3776)
- src/pipeline/replies.ts — checkReplies (AaKXO0XS9wXe4TtrWuzz) — [PR #57](https://github.com/vasusadariya/radar/pull/57) — The tests caught 7 of 8 deliberate breaks

### Duplicate characters in regular expressions (S5869)
- src/pipeline/easy-apply.ts — cleanBody (AaKXO0Xh9wXe4TtrWuz2) — [PR #60](https://github.com/vasusadariya/radar/pull/60) — The tests caught 7 of 8 deliberate breaks; closure unconfirmed: AaKXO0Xh9wXe4TtrWuz2

### Nested ternaries (S3358)
- src/lib/capture.ts — parseLikes (AaKXO0Xs9wXe4TtrWu0C) — [PR #58](https://github.com/vasusadariya/radar/pull/58) — The tests caught 8 of 8 deliberate breaks

### Regular expression matching with exec (S6594)
- src/lib/capture.ts — parseLikes (AaKXO0Xs9wXe4TtrWu0B) — [PR #59](https://github.com/vasusadariya/radar/pull/59) — The tests caught 8 of 8 deliberate breaks


<details><summary>Dropped, blocked or carried over</summary>

### Behavior proof did not pass
Next: Read the failed check before revising the witness or fix.

- **Dropped:** src/pipeline/replies.ts — AaKXO0XS9wXe4TtrWuz0 — pin changes files outside tests/alibi-102143a1a4eeea89.test.ts
- **Dropped:** src/lib/finders.ts — AaKXO0YY9wXe4TtrWu0K — pin changes files outside tests/alibi-2979c5cacf7c5769.test.ts
- **Dropped:** src/lib/auth.ts — AaKXO0Yp9wXe4TtrWu0P, AaKXO0Yp9wXe4TtrWu0Q — pin changes files outside tests/alibi-31f1d328f8b40b4c.test.ts
- **Dropped:** src/lib/capture.ts — AaKXO0Xs9wXe4TtrWu0D — 6 of 8 caught; survived: line 30: remove .toLowerCase(), line 43: return empty string
- **Dropped:** src/worker/funding.ts — AaKXO0ZP9wXe4TtrWu0R — pin changes files outside tests/alibi-3f5c765a62273a99.test.ts
- **Dropped:** src/app/outreach-actions.ts — AaKXO0XF9wXe4TtrWuzw — 3 of 6 caught; survived: line 64: flip boolean to true, line 66: return null, line 66: return empty string
- **Dropped:** src/pipeline/easy-apply.ts — AaKXO0Xh9wXe4TtrWuz5, AaKXO0Xh9wXe4TtrWuz6 — 2 of 8 caught; survived: line 227: negate condition, line 227: negate condition, line 237: negate condition…
- **Dropped:** src/lib/web.ts — AaKXO0Yh9wXe4TtrWu0N — Tests failed (exit 1)

### Do not evaluate copied source; import the real module and exercise its exported callers
Next: Read the recorded job evidence and decide whether to retry.

- **Dropped:** src/worker/funding.ts — AaKXO0ZP9wXe4TtrWu0S — Do not evaluate copied source; import the real module and exercise its exported callers
- **Dropped:** src/app/actions.ts — AaKXO0Vl9wXe4TtrWuzf — Do not evaluate copied source; import the real module and exercise its exported callers

### No coverage hits inside the flagged function in its real file; exercise it through the real module
Next: Read the recorded job evidence and decide whether to retry.

- **Dropped:** src/lib/use-action.ts — AaKXO0YE9wXe4TtrWu0E — No coverage hits inside the flagged function in its real file; exercise it through the real module

### Typecheck failed
Next: Check which file the compiler names before retrying.

- **Dropped:** src/pipeline/easy-apply.ts — AaKXO0Xh9wXe4TtrWuz8 — Target typecheck failed
- **Dropped:** src/pipeline/easy-apply.ts — AaKXO0Xh9wXe4TtrWuz1 — Target typecheck failed
- **Dropped:** src/worker/funding.ts — AaKXO0ZP9wXe4TtrWu0T, AaKXO0ZP9wXe4TtrWu0U — Target typecheck failed
- **Dropped:** src/lib/web.ts — AaKXO0Yh9wXe4TtrWu0M — Target typecheck failed
- **Dropped:** src/pipeline/easy-apply.ts — AaKXO0Xh9wXe4TtrWuz3 — Target typecheck failed

- **Never started:** 29 jobs

</details>

## Skipped issues
- Fewer than 3 possible mutants — 2 issues
- No matching TypeScript function — 5 issues
- Only .ts source files are supported in v1 — 44 issues

## Timeline
- 2026-12-21 · Stop: Night window ended
- Planner order: model ratings (49 model, 0 fallback)
- Start: Dec 21, 2026, 11:42 AM IST; end: 6:12 PM IST
- Total: 6h 30m 0s; working: 2h 1m 30s; idle: 4h 28m 27s; outage wait: 0h 0m 0s; paused: 0h 0m 1s; machine asleep or suspended: 0h 0m 0s
- Jobs started: 20; merged: 4; Tirion launches: 61; recorded Tirion tokens: 10876203; Tirion model: gemini-3.5-flash-lite; recorded model requests: 726
- Jobs were spaced at least 20 minutes apart
- Battery time: 0h 0m 0s; Crashes: 0; recoveries: 0; outage waits: 0

## Check it yourself
- Read the exact SonarQube analysis and proof in each job PR, or inspect the ledger and `runs/2026-12-21/run.jsonl`.
- Preview from the ledger: `npm run report -- 2026-12-21`.
- Opening prose: Reporter model.
