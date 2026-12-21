# Alibi experiments

The experiment scripts were removed on Dec 21 after SonarQube's CLI-argument security checks flagged them; they remain in git history.

Run order: 1 → 3 → 2. Read all 179 lines of `SPEC.md`. No product code or spec changes; no commits in Alibi. Only experiment refs were pushed to Radar, `main` was unchanged, and nothing was merged. No Sonar token value is included below. The reporting session used provider `openai_codex` with requested model `gpt-6.2-sol`. The successful child JSON independently reported `openai_codex` and configured/effective model `gpt-6.2-sol`.

## 1. Tirion under Omega — one file, no asks

Command (exit 0):

```sh
tirion --help
```

Exact relevant output excerpts (omissions between blocks; full output in session tool call `call_b429bca78c72427ebc2f6014c10145a0`):

```text
  -p, --prompt <PROMPT>
          Run one prompt without opening the TUI and print the answer. Repeat --prompt to queue
          prompts and run them in order.
```

```text
          - Use `--prompt -` to read UTF-8 or BOM-marked UTF-16 stdin. Without `--prompt -`, piped
          stdin is read automatically and prepended to the first prompt.
```

```text
      --format <FORMAT>
          Output shape for a non-interactive --prompt run. Run `tirion help headless` for a usage
          overview.

          Possible values:
          - text:        The answer: streamed onto a terminal, written once when redirected
          - jsonl:       Versioned PromptWireEvent JSONL, opening with a stream_header at
            schema_version 1
          - result-json: One aggregate JSON object after the run completes (CI-friendly)
```

```text
      --prompt-permission-mode <MODE>
          What happens when a request needs approval during --prompt.
```

```text
          - fail-on-ask:      Deny approval requests and exit non-zero. Background requests
            discovered only after success are denied without changing the completed exit code
```

```text
      --timeout <SECONDS>
          Wall-clock bound for the whole `--prompt` run. Includes background work still running
          after the answer.
```

```text
  75  connection lost — the provider was unreachable after retrying; the same
      command is safe to run again
```

All four flags and their specified values are supported. No missing or incorrect flags found. The help defines `75` more broadly than “the provider connection dropped.” Flag and stdin documentation are not evidence that a child authenticated, got permission to write, or returned all expected JSON fields.

Commands (both exit 0):

```sh
env -u SONAR_TOKEN npm view @future-agi/omega-core@1.5.0 version exports --json
prefix=$(mktemp -d "$TMPDIR/alibi-omega.XXXXXX") && printf 'Omega install prefix: %s\n' "$prefix" && env -u SONAR_TOKEN npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @future-agi/omega-core@1.5.0
```

The first output was a JSON object with version `1.5.0` and public export `./subagents`, pointing to `./dist/subagents.d.ts` and `./dist/subagents.js`. The raw export map is in session task 5. Exact installation output:

```text
Omega install prefix: /private/tmp/tirion-501-sessions/f8ad301a/sess_c9bb89c6ae782f20/alibi-omega.qhzXj6

added 2 packages in 5s
```

The installed `dist/subagents.d.ts` declares `createShellSubagentProfile`, `SubagentSupervisor.start(input)` and `.wait(id)`, and accepts `sandbox` and `stdin` in `SubagentRunInput`. The installed `dist/sandbox.d.ts` documents that with `inheritEnv: false`, `PATH`, `HOME`, temp variables, `env` and `secretEnv` can reach the command. It also says the local sandbox's root does **not** confine what spawned commands can read on the host. These are package declarations, not runtime results.

Headless guide command and exact relevant output:

```sh
env -u SONAR_TOKEN tirion help headless
```

```text
--access selects a built-in access level and --access-profile selects a custom access level; both choose which operations become Ask, Allow, or Deny; --prompt-permission-mode (auto-approve-ask, allow-and-record, or fail-on-ask) separately decides what an Ask does when no interactive UI exists. fail-on-ask therefore does not make policy stricter by itself—it fails the run when the selected preset or configured rules produce an Ask.
```

The tested child invocation used **`--mode build --access workspace --prompt-permission-mode fail-on-ask`**, with `--format result-json --timeout 900 --ephemeral` and a temporary `--session-storage-dir`. `workspace` allowed the write in the child's own checkout; `fail-on-ask` did not auto-approve anything. The child's own permissions and the outer session's one-time launch approval are separate.

```sh
node --check experiments/tirion-omega.mjs
env -u SONAR_TOKEN node experiments/tirion-omega.mjs /private/tmp/tirion-501-sessions/f8ad301a/sess_c9bb89c6ae782f20/alibi-omega.qhzXj6
env -u SONAR_TOKEN node experiments/tirion-omega.mjs /private/tmp/tirion-501-sessions/f8ad301a/sess_c9bb89c6ae782f20/alibi-omega.qhzXj6 /private/tmp/tirion-501-sessions/f8ad301a/sess_c9bb89c6ae782f20/alibi-tirion-vrklsN
```

The first launch (task 15) scrubbed the canary but exited `1`: `could not create ~/.tirion/workspaces/alibi-tirion-vrklsn-b401993fa8db44241388d4e2afb78510, where Tirion keeps its files: Operation not permitted (os error 1)`. The retry (task 20, last command above) started with one-time outer approval. The child authenticated and exited `0`, but made no tool calls: `No file was created. Your latest message says there are no active instructions until a later snapshot.` That run used the §5 generic prompt with the concrete task on stdin. The successful launch (task 23, same last command after changing the script) passed the concrete task as `--prompt` **and** stdin; it did not isolate whether stdin alone was the cause of the preceding result.

Exact proof lines from task 23:

```text
{"status":"succeeded","exitCode":0}
SONAR_TOKEN absent before exec
tirion: session sess_88f6ef2f5fcbed29
tool: write_file, omega-proof.txt
tirion: completed in 5s, 1 tool call, 1 file, gpt-6.2-sol, 17,018 input and 70 output tokens, $0.02, session sess_88f6ef2f5fcbed29
?? omega-proof.txt
Expected file contents: verified
```

The real credential was removed before starting Omega. The supervisor had only a nonsecret canary under that variable name; the shell immediately before `exec tirion` verified that the variable was absent with `inheritEnv: false`. Successful provider responses and the tool write establish that child authentication worked without the inherited variable. The wrapper checked both the bytes and that this was the only Git change.

Returned `result-json`: [full child result](tirion-omega-result.json). Selected fields are shown below; the original stdout is also in session tool output handle `43feb3a2a3150bca02d5e7684c0821e78f5019ceb485981c6298bc19a6ea2102` (task 23).

```json
{
  "schema_version": 1,
  "session_id": "sess_88f6ef2f5fcbed29",
  "outcome": {"status": "completed"},
  "exit_code": 0,
  "exit_classification": "success",
  "turn_ids": ["turn-1"],
  "final_text": "Created `omega-proof.txt` containing `omega proof` followed by a final newline. No other files were edited, and nothing was committed or pushed. No PR was opened.",
  "stop_reason": "end_turn",
  "tools": {"calls": 1, "successes": 1, "errors": 0, "denials": 0},
  "permissions": {"mode": "fail-on-ask", "auto_approved": 0, "denied": 0},
  "usage": {"turn": {"input_tokens": 17018, "output_tokens": 70, "reasoning_output_tokens": 0, "cached_input_tokens": 8483, "provider_request_attempts": 2}},
  "provider": "openai_codex",
  "configured_model": "gpt-6.2-sol",
  "effective_model": "gpt-6.2-sol",
  "memory_extraction_route": {"provider": "openai_codex", "model": "gpt-6-luna"},
  "model_steps": 2,
  "sandbox_degraded": false,
  "approval_bypass": false
}
```

## 3. Tests and coverage — passed; SonarQube coverage 64.7%

Preflight command (exit 0):

```sh
for name in TARGET_REPO SONAR_TOKEN SONAR_ORG SONAR_PROJECT_KEY DATABASE_URL DIRECT_URL; do if printenv "$name" >/dev/null; then printf '%s=set\n' "$name"; else printf '%s=unset\n' "$name"; fi; done
node --version
npm --version
```

Exact output (presence only):

```text
TARGET_REPO=set
SONAR_TOKEN=set
SONAR_ORG=set
SONAR_PROJECT_KEY=set
DATABASE_URL=set
DIRECT_URL=set
v24.2.0
11.21.3
```

Target preflight showed `main`, an empty `git status --short`, `DATABASE_URL: postgres=true localhost=true`, and both `.env.local: absent` and `.env.test: absent`. The experiment script independently rechecked those constraints, removed the Sonar token from the test process, and supplied the same validated `DATABASE_URL` as both database variables. It expanded the same seven test files as Radar's `npm test` and added Node's native TAP and lcov reporters.

```sh
node --check experiments/coverage.mjs
env -u SONAR_TOKEN node experiments/coverage.mjs "$TMPDIR/alibi-coverage"
```

Exact output excerpts (full TAP in `$TMPDIR/alibi-coverage/tests.tap`, also session task 29):

```text
1..30
# tests 30
# suites 0
# pass 30
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 5834.764417
```

```text
# all files        |  90.17 |    74.02 |   67.77 |
```

```text
Test exit: 0
lcov source records: 16
```

```sh
prefix=$(mktemp -d "$TMPDIR/alibi-sonar.XXXXXX") && printf 'Scanner install prefix: %s\n' "$prefix" && env -u SONAR_TOKEN npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @sonar/scan && env -u SONAR_TOKEN "$prefix/node_modules/.bin/sonar" --help
node --check experiments/sonar.mjs
node experiments/sonar.mjs branch "$TARGET_REPO" "$TMPDIR/alibi-sonar.Hce2Lp" "$TMPDIR/alibi-coverage/sonar" alibi-exp/coverage - - "$TMPDIR/alibi-coverage/lcov.info"
```

Install output: `added 48 packages in 5s`. The subsequent help command in that line exited `127` (`.bin/sonar: No such file or directory`). `@sonar/scan@5.1.0` declares `sonar-scanner-npm` as its executable; the wrapper uses that. It supplied `-Dsonar.javascript.lcov.reportPaths=<absolute lcov path>` and used a named Sonar analysis branch, `alibi-exp/coverage`, without publishing a Git branch or scanning `main` as main. The coverage report and scan both used Radar commit `66c71ad92af162e47b360dfe17cfdcd370707a55`.

Exact scanner and measure output excerpts (full output in task 37):

```text
[INFO]  ScannerEngine: Analysing [/private/tmp/tirion-501-sessions/f8ad301a/sess_c9bb89c6ae782f20/alibi-coverage/lcov.info]
[INFO]  ScannerEngine: QUALITY GATE STATUS: PASSED - View details on https://sonarcloud.io/dashboard?id=vasusadariya_radar&branch=alibi-exp%2Fcoverage&resolved=false
Scanner exit: 0
GET /api/measures/component?component=vasusadariya_radar&branch=alibi-exp%2Fcoverage&metricKeys=coverage%2Cline_coverage%2Cbranch_coverage -> HTTP 200 {"component":{"id":"AaKH6V2JJ7LJmMAkX0xY","key":"vasusadariya_radar","name":"radar","qualifier":"TRK","measures":[{"metric":"coverage","value":"64.7","bestValue":false},{"metric":"branch_coverage","value":"74.0","bestValue":false},{"metric":"line_coverage","value":"63.1","bestValue":false}],"branch":"alibi-exp/coverage"}}
```

The gate API for coverage analysis `b3fc007a-dcd9-4fa9-81ac-90be32bb2caa` reported `OK`. Node's 90.17% line coverage is for the 16 files recorded in lcov; SonarQube reported 63.1% line coverage and 64.7% overall for its wider analyzed source scope. Those figures are not interchangeable.

## 2. SonarQube gate on a pull request — night baseline and draft PR both `OK`

GitHub login and origin were verified, and the original Radar checkout was left on `main`. The scratch clone used for the experiment was `$TMPDIR/alibi-radar.kXPUZF`. The clone and the remote night branch started from `66c71ad92af162e47b360dfe17cfdcd370707a55`.

```sh
checkout="$TMPDIR/alibi-radar.kXPUZF"
env -u SONAR_TOKEN git -C "$checkout" switch --no-track -c alibi-exp/night origin/main
env -u SONAR_TOKEN git -C "$checkout" push origin HEAD:refs/heads/alibi-exp/night
node experiments/sonar.mjs branch "$checkout" "$TMPDIR/alibi-sonar.Hce2Lp" "$TMPDIR/alibi-night-scan" alibi-exp/night - - "$TMPDIR/alibi-coverage/lcov.info"
env -u SONAR_TOKEN git -C "$checkout" switch --no-track -c alibi-exp/item alibi-exp/night
```

```text
Switched to a new branch 'alibi-exp/night'
 * [new branch]      HEAD -> alibi-exp/night
Scanner exit: 0
Switched to a new branch 'alibi-exp/item'
```

Night scan task 40: scanner passed; the API returned HTTP 200 and `projectStatus.status: OK` for analysis `a4dbcf72-94cb-42c2-87f1-3756bc14417b`. Sonar classified `alibi-exp/night` as `SHORT`.

The only diff was `+// Alibi quality-gate experiment: comment-only change.` appended to `src/lib/scoring.ts`; `git diff --check` passed. No executable lines or lcov source line numbers changed.

```sh
env -u SONAR_TOKEN git -C "$checkout" add -- src/lib/scoring.ts
env -u SONAR_TOKEN git -C "$checkout" commit -m 'Add quality gate experiment comment'
env -u SONAR_TOKEN git -C "$checkout" push origin HEAD:refs/heads/alibi-exp/item
env -u SONAR_TOKEN gh pr create --repo vasusadariya/radar --base alibi-exp/night --head alibi-exp/item --draft --title 'Check the quality gate on a night branch' --body 'Comment-only change to verify draft PR analysis against the night branch.'
```

```text
[alibi-exp/item 953e8b9] Add quality gate experiment comment
 1 file changed, 1 insertion(+)
 * [new branch]      HEAD -> alibi-exp/item
https://github.com/vasusadariya/radar/pull/1
```

The commit body contained no co-author trailer. After approval #15, the scan command first compared the remote PR's head SHA to the clean local checkout:

```sh
set -e
checkout="$TMPDIR/alibi-radar.kXPUZF"
meta=$(env -u SONAR_TOKEN gh api repos/vasusadariya/radar/pulls/1 --jq '[.state,.draft,.base.ref,.head.ref,.head.sha,.merged] | @tsv')
printf '%s\n' "$meta"
expected=$(printf 'open\ttrue\talibi-exp/night\talibi-exp/item\t%s\tfalse' "$(git -C "$checkout" rev-parse HEAD)")
test "$meta" = "$expected"
test -z "$(git -C "$checkout" status --porcelain)"
node experiments/sonar.mjs pr "$checkout" "$TMPDIR/alibi-sonar.Hce2Lp" "$TMPDIR/alibi-pr-1-scan" 1 alibi-exp/night alibi-exp/item "$TMPDIR/alibi-coverage/lcov.info"
```

Exact output excerpts (full output in task 51):

```text
open	true	alibi-exp/night	alibi-exp/item	953e8b9f531c01a3a100630478ecfc45bc1c8714	false
[INFO]  ScannerEngine: QUALITY GATE STATUS: PASSED - View details on https://sonarcloud.io/dashboard?id=vasusadariya_radar&pullRequest=1
Scanner exit: 0
GET /api/qualitygates/project_status?analysisId=95044de2-b6c3-4357-b52c-469505839ae6 -> HTTP 200 {"projectStatus":{"status":"OK","conditions":[{"status":"OK","metricKey":"new_reliability_rating","comparator":"GT","periodIndex":1,"errorThreshold":"1","actualValue":"1"},{"status":"OK","metricKey":"new_security_rating","comparator":"GT","periodIndex":1,"errorThreshold":"1","actualValue":"1"},{"status":"OK","metricKey":"new_maintainability_rating","comparator":"GT","periodIndex":1,"errorThreshold":"1","actualValue":"1"},{"status":"OK","metricKey":"new_duplicated_lines_density","comparator":"GT","periodIndex":1,"errorThreshold":"3","actualValue":"0.0"},{"status":"OK","metricKey":"new_security_hotspots_reviewed","comparator":"LT","periodIndex":1,"errorThreshold":"100","actualValue":"100.0"}],"periods":[],"ignoredConditions":false}}
```

The compute task `AaKH_0fQj1aeBqF5uwNf` returned HTTP 200, `status: SUCCESS`, `pullRequest: "1"` and analysis ID `95044de2-b6c3-4357-b52c-469505839ae6`. The scanner and API agreed: **the draft PR into `alibi-exp/night` was gated and returned `OK`**. This comment-only change did not exercise a new-code coverage condition. The `main` fallback was not needed; PR #1 remains open and unmerged.

| Experiment | What worked | What failed or remains unverified | What `SPEC.md` should change |
|---|---|---|---|
| Tirion and Omega (§5) | The child authenticated through `openai_codex` / `gpt-6.2-sol`; one exact file, one successful tool call, zero asks/denials; `SONAR_TOKEN` absent at exec. | Initial workspace registration was denied by the outer sandbox; a successful model turn with the generic prompt produced no file. | Add `--mode build --access workspace`; retain `fail-on-ask`. Supply the concrete task explicitly and verify the expected diff, not just exit `0`. Document workspace metadata and authentication prerequisites; `inheritEnv: false` is not host filesystem isolation. Describe `75` as provider unreachable after retries. |
| Tests and coverage (§§1, 6, 10) | 30 passed, none skipped; 16 lcov source records; SonarQube returned 64.7% overall coverage. | Initial executable name was wrong. Node and SonarQube use different coverage scopes. | Document Node's native lcov flags and `sonar-scanner-npm` for a direct installed binary. Reconcile `TEST_DATABASE_URL` with the validated `DATABASE_URL` pinned into both child database variables. |
| Draft PR gate (§6) | The pushed night baseline and the draft PR into it both returned `OK`; scanner and API agreed for the verified PR head SHA. | `main` fallback was unnecessary; the comment-only test did not exercise the new-code coverage threshold. | Keep the night-branch policy. Read the gate by analysis ID from the scanner's compute task, not just the latest project result. |

## Slice 6: first live drill (2026-12-20)

- The first live drill refused to kill anything: it looked between the saved Tirion intent and the moment Tirion's wrapper took its lock. The offline fixture had started the wrapper first, which hid the gap. The fixture now uses the real order.
- Tirion was failing at the same time because the ChatGPT plan behind it had ended. The crew treated that as an outage, as intended, but the log did not say why. It now does.
- Tirion runs on `gemini-3.5-flash-lite` from this point. Earlier runs used `gpt-6.2-sol`.
- Tool note: the code in this fix was written with Claude, not Tirion, to keep Tirion's free daily quota for the overnight run.

## Slice 7: running a whole night on a free model (2026-12-20)

- The live drill (`runs/drill/2026-12-20-2.md`) passed at all three kill points.
- In that run the free model needed about 21 requests per job, and one edit ran for ten minutes before Tirion marked it `incomplete`. One Tirion run is now limited to 300 seconds, its stop reason and request count are logged, and `--every N` spaces jobs out so the daily limit lasts the night.
- Tool note: this change was also written with Claude, not Tirion, for the same quota reason as slice 6.
