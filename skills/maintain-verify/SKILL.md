---
name: maintain-verify
description: Use to re-check a repo's proven omp-verify skill: drive every feature live and end in exactly one outcome (clean, changed, blocked).
---

# Maintain verify

Re-check a repo's proven verify skill at `.omp/skills/verify/`. Re-derive each feature from source, drive every feature live, fix map drift only, report product regressions, and end the pass in exactly one outcome: `clean`, `changed`, or `blocked`.

Installation: this skill ships at `skills/maintain-verify/` in the omp-verify package. Link that directory into a skills directory omp discovers. There is no install command.

The skill adds no timeout of its own. Waits are the CLI's limits, including `maintain run --step-timeout`.

## Steps

1. Locate the target. Read `.omp/skills/verify/config.json` from the repo root.

```sh
cat .omp/skills/verify/config.json
```

Observable result: the file exists and carries a non-null `proven`. If the file is missing, stop and point to `create-verify`. If `proven` is `null`, stop: a draft is proven by `create-verify` first. Never invent a target.

2. Clean base. Check that `git status --porcelain` shows nothing outside `.omp/skills/verify/`, and confirm the repo's own check command from the `harnesses` field `detect` reports.

```sh
git status --porcelain
omp-verify detect
```

Observable result: `git status --porcelain` lists no path outside `.omp/skills/verify/`, and the check command `data.harnesses` names exits 0. Otherwise report to the owner and stop.

3. Index hygiene. Read the map grammar from `features/README.md` and `omp-verify map check --help`.

```sh
omp-verify map check --help
omp-verify map check
```

Observable result: `map check` exits 0 with `data.ok: true`. Otherwise exit 1 `check_failed`; fix each problem in `error.context` under `.omp/skills/verify/` only, then rerun.

4. Source wave. Spawn one read-only subagent per feature file, run concurrently. Each subagent reads its feature file and the source the file names, never drives, and never edits. It returns exactly this shape:

```text
feature: <id>
summary: <one paragraph from source>
entry points: <path:line>, ...
likely drift: none | <claim> (<path:line>), ...
live recipe: <one omp-verify command sequence>
```

Observable result: every feature file has one returned record in that shape. The coordinator spot-checks every cited drift claim and does not re-prove clean claims.

5. Live pass. Read the dry-run plan first, then drive every feature live.

```sh
omp-verify maintain run --dry-run
omp-verify maintain run
```

Observable result: `maintain run --dry-run` exits 0 with `data.dryRun: true` and `data.features[]` each with its `plan`; it drives nothing and writes nothing. Live `maintain run` exits 0 with `data.passId`, `data.reportPath`, and `data.driven[]`; record `data.passId`. The report lives at `$OMP_VERIFY_HOME/maintain/<pass-id>/report.json`. Every feature is driven even when the source wave reports no drift. Failed features exit 1 `check_failed` with message `Maintain run failed for features: ...` and the same data in `error.context`; the pass id is `error.context.passId` then. Each drive record in `driven[]` (and in report `drives[]`) carries `feature`, `at`, `ok`, `failedPhase`, `failedStep` (`{n, action, command, error}`), `failedCommand` (`{argv, error}`), `doctor[]` (`{at, when, ok, detail, runId}`), `runIds`, `evidenceDirs`, `featureSha256`, and `configSha256`. There is no top-level `error` field: the error text is `failedStep.error` for a failed drive step and `failedCommand.error` otherwise.

6. Doctor failure. A doctor run comes before each feature's first drive and after any failed drive. Only a doctor failure before a feature's first drive exits 1 `check_failed` with message `Doctor failed for <feature>`; it stops the invocation and increments `error.context.doctorFailures`. Read the failed pass's doctor run from `error.context.driven[]`: find the record with `failedPhase: "doctor"` and read `failedCommand.error` and `doctor[].detail`; both carry each failed check's name, detail and fix. A doctor run after a failed drive is diagnosis only: it is recorded in that drive's `doctor[]` with `when: "after-failed-drive"`, does not count toward `doctorFailures`, and the run still reports `Maintain run failed for features: ...`. When the failure names skill drift (config, extension path, skill path), make one fix under `.omp/skills/verify/`, confirm host prerequisites, and rerun the pass once:

```sh
omp-verify doctor
omp-verify maintain run --pass <pass-id>
```

Observable result: `omp-verify doctor` is the host-prerequisite check only and exits 0 with `ok: true`; it does not show the failed pass's doctor run. Then `maintain run --pass <pass-id>` continues the pass; triage any failed features at step 7. A second counted doctor failure in the pass: `maintain run --pass <pass-id>` refuses further drives and the outcome is `blocked` (`doctor` reason): go to step 9.

7. Triage each failed feature from its drive record (`failedStep`, `failedCommand.error`, `doctor[]`, `evidenceDirs`) and the source wave.

- Wrong or missing user-POV text, command, or result is map drift. Fix `features/<id>.md`, check the map, re-drive the feature until it passes, then record the drift mark:

```sh
omp-verify map check
omp-verify maintain run --pass <pass-id> --feature <id>
omp-verify maintain mark --pass <pass-id> --feature <id> --drift --note "<what changed>"
```

A `config.json` edit invalidates every feature's drive: re-drive all features with `omp-verify maintain run --pass <pass-id>` (no `--feature`), then record the drift mark.

- Broken product behaviour is a regression. Never edit that feature's file and never edit product code; record the regression:

```sh
omp-verify maintain mark --pass <pass-id> --feature <id> --regression --note "<what is broken>"
```

- A feature that cannot be reached here is verified-unreachable. State the missing prerequisite in the feature's Gotchas first. If the map omits it, that is drift: edit the Gotchas, check the map, re-drive the feature, record the drift mark, then mark it unreachable:

```sh
omp-verify map check
omp-verify maintain run --pass <pass-id> --feature <id>
omp-verify maintain mark --pass <pass-id> --feature <id> --drift --note "<prerequisite added>"
omp-verify maintain mark --pass <pass-id> --feature <id> --unreachable --prerequisite "<what is missing>"
```

If the prerequisite is already in Preconditions or Gotchas, only the `--unreachable` mark is needed.

Observable result: `maintain mark` prints `{passId, mark}`. `--unreachable` records the route from the failed drive (phase, step, command, error); the agent never passes a route. The prerequisite must appear in the feature's Preconditions or Gotchas. A later drive of that feature makes regression and unreachable marks stale; re-mark them after a still-failing drive. Drift marks stay current.

8. Every edited feature is re-driven. After the last edit, rerun each edited feature:

```sh
omp-verify maintain run --pass <pass-id> --feature <id>
```

After an edit to `config.json`, every feature's drive is stale: rerun all features without `--feature`:

```sh
omp-verify maintain run --pass <pass-id>
```

Observable result: each edited feature's latest drive is recorded and passes, or is triaged again at step 7. After a `config.json` edit, every feature's latest drive is recorded and passes.

9. Decide the outcome once.

```sh
omp-verify maintain outcome --pass <pass-id>
```

Observable result: exactly one outcome. `clean` exits 0 with no branch and no PR. `changed` exits 0 with `data.pr` (`title`, `body`): make one branch and one PR holding only `.omp/skills/verify/` files, titled and described from `data.pr`; re-read every changed file first; push only when the owner asked for a PR. `blocked` exits 1 `check_failed` with the full data in `error.context`: make no PR; report every reason in `error.context.reasons` (each has a `message`). The data also carries `regressions`, `verifiedUnreachable`, `features[]` with `evidenceDirs`, `productChanges`, and `skillChanges`.

10. Report to the owner from the step 9 `maintain outcome` data (`data`, or `error.context` for blocked): the `outcome`, every reason in `reasons[]` (each with its `message`), each regression in `regressions[]` (`{feature, note, evidenceDirs}`), each verified-unreachable feature in `verifiedUnreachable[]` (`{feature, prerequisite, route, evidenceDirs}`), and `passId`. The report path is `data.reportPath` from step 5, or `error.context.reportPath` when step 5 exited 1. Use `cat` to read the full pass record (`drives[]` with `evidenceDirs`, `marks[]`, latest `outcome`) for citing evidence by path; it holds no grouped regression or unreachable lists and no report path, and its `marks` include stale ones. Report from the outcome data.

```sh
cat <report-path>
```

Observable result: the agent's report to the owner names the outcome, every reason, each regression with its evidence dirs, each verified-unreachable feature with prerequisite, route and evidence dirs, the pass id and the report path.

## Rules

- Edit only `.omp/skills/verify/`. Never edit product code.
- Fix map drift in the map and re-drive it. Report a product regression; never document it as intended behaviour.
- Never weaken a journey to pass.
- A verified-unreachable feature needs the missing prerequisite stated in its Preconditions or Gotchas and the route copied from an attempted, failed drive. Never skip a feature silently.
- Clean up only through `omp-verify cleanup` or `omp-verify omp stop`. Never stop processes by name.
- Evidence lives under `$OMP_VERIFY_HOME`. Cite it by path; keep it out of the repo worktree.
- Never read or copy credential files. Credentials reach the isolated profile only through omp's own login or environment keys.
- Keep run notes in a scratch location. Never commit them.
