# Alibi — 2026-12-18-2

**Stop:** Job limit reached
**Needs you:** [Review the draft](https://github.com/vasusadariya/radar/pull/7)

## Merged
- typescript:S3358: parseLikes (AaKI9B-jemZGFiFRHEV0) — [PR #3](https://github.com/vasusadariya/radar/pull/3) — 5 of 5 caught
- typescript:S4624: draftFollowUp (AaKI9B-UemZGFiFRHEVm) — [PR #4](https://github.com/vasusadariya/radar/pull/4) — 4 of 5 caught; survived: line 139: negate condition
- typescript:S6594: parseAgeHours (AaKI9B-jemZGFiFRHEVx) — [PR #5](https://github.com/vasusadariya/radar/pull/5) — 7 of 8 caught; survived: line 42: negate condition
- typescript:S7758: safeEqual (AaKI9B_CemZGFiFRHEWB, AaKI9B_CemZGFiFRHEWC) — [PR #6](https://github.com/vasusadariya/radar/pull/6) — 4 of 4 caught

## Dropped, blocked or carried over
- **Dropped:** AaKI9B-4emZGFiFRHEV8 — Tests failed (exit 1) a non-valid status is still shown with an unknown score: Expected values to be strictly deep-equal: + actual - expected  + null - { -   domain: 'example.com', -   email: 'ada\@example.com', -   note: 'Hunter score ?, accept_all', -   source: 'HUNTER', -   verified: false - } : 'ERR_ASSERTION': ~ zero is a score and missing verification adds no suffix: Expected values to be strictly deep-equal: + actual - expected  + null - { -   domain: 'example.com', -   email: 'ada\@example.com', -   note: 'Hunter score 0', -   source: 'HUNTER', -   verified: false - } : 'ERR_ASSERTION': ~ null score and empty status produce no comma or trailing space: Expected values to be strictly deep-equal: + actual - expected  + null - { -   domain: 'example.com', -   email: 'ada\@example.com', -   note: 'Hunter score ?', -   source: 'HUNTER', -   verified: false - } : 'ERR_ASSERTION': ~ hunter reports the score and appends only a nonempty verification status: '3 subtests failed': 'ERR_TEST_FAILURE'
- **Carried over:** AaKI9B-jemZGFiFRHEV1 — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-UemZGFiFRHEVl — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B_VemZGFiFRHEWD — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-0emZGFiFRHEV6 — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-0emZGFiFRHEV5 — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-uemZGFiFRHEV2 — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-cemZGFiFRHEVq, AaKI9B-cemZGFiFRHEVt — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B_VemZGFiFRHEWE — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-MemZGFiFRHEVk — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-cemZGFiFRHEVu — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-jemZGFiFRHEVz — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-cemZGFiFRHEVn — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-cemZGFiFRHEVr, AaKI9B-cemZGFiFRHEVs — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B_VemZGFiFRHEWF, AaKI9B_VemZGFiFRHEWG — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-jemZGFiFRHEVy — carried over at prepare: Job limit reached
- **Carried over:** AaKI9B-cemZGFiFRHEVp — carried over at prepare: Job limit reached

## Skipped issues
- Fewer than 3 possible mutants — 11 issues
- No matching TypeScript function — 5 issues
- Only .ts source files are supported in v1 — 79 issues

## Run totals
- Start: 2026-12-18T11:39:43.520Z; end: 2026-12-18T12:12:55.074Z
- Total: 0h 33m 11s; working: 0h 32m 59s; idle: 0h 0m 0s; outage wait: 0h 0m 0s; paused: 0h 0m 11s
- Jobs started: 5; merged: 4; Tirion launches: 9; recorded Tirion tokens: 474190
- Open issues: 120 before / 117 at last scan
- Crashes: 3; resumes: 3; outage waits: 0
