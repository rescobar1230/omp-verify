---
name: create-verify
description: Use to generate and prove a repo's omp-verify skill under .omp/skills/verify/ (detect, init, map check, proof run).
---

# Create verify

Generate and prove a repo's own verify skill at `.omp/skills/verify/`. Interview the repo, not the owner. The owner answers only for a fact the repo cannot show, such as an environment key or a login the drive needs.

Installation: this skill ships at `skills/create-verify/` in the omp-verify package. Link that directory into a skills directory omp discovers. There is no install command.

The skill adds no timeout of its own. Waits use the CLI's limits, including `proof run --step-timeout`.

## Steps

1. Clean base. Check the worktree and run the repo's own check command from `detect` `harnesses`: an `npm-script` named `check` or `test`, or `pytest`. Before `detect` has run, read the command from the repo manifest and confirm it against `detect` in step 3.

```sh
git status --porcelain
npm run check
```

Observable result: `git status --porcelain` shows no unexpected changes and the check command exits 0. If the base fails, fix it first or report it to the owner and stop. A skill written against a broken base is wrong.

2. Host prerequisites.

```sh
omp-verify doctor
```

Observable result: exit 0 with `ok: true`, `command: "doctor"`, and every required check passing. Otherwise read `error.fix`, follow it, and rerun.

3. Inspect the repo.

```sh
omp-verify detect
```

Observable result: exit 0. Record `data.surface`, `data.others`, `data.run`, `data.harnesses`, `data.featureCandidates`, and `data.existingSkill`. On exit 2, read `error.fix` and follow it.

Answer every interview question from these fields and the source code. Fields include `surface` (`kind`, `markers`), `run` (`command`, `source`), `harnesses` (`kind`, `path`, `command`), and `featureCandidates` (`id`, `title`, `kind`, `source.path`, `source.line`). Ask the owner only for a fact the repo cannot show.

4. Write the seeded verify skill.

```sh
omp-verify init --dry-run
omp-verify init
```

Add `--model <provider/id>` when the isolated profile lists no Haiku model. Add `--force` only when the owner asked to replace an existing skill.

```sh
omp-verify init --model <provider/id>
omp-verify init --force
```

Observable result: `init --dry-run` exits 0 with `data.dryRun: true` and writes nothing. If an existing skill is present without `--force`, `dry-run` exits 0 with `data.refused: true`; stop and confirm with the owner before using `--force`. The real `omp-verify init` exits 0 and writes `.omp/skills/verify/config.json`, `.omp/skills/verify/SKILL.md`, `.omp/skills/verify/features/README.md`, and seeded feature files. Exit 1 with rule `map-empty` means no feature candidates were seeded; continue with step 5 and add feature files from source.

5. Rewrite the feature map from source. Start with every seeded `features/<id>.md`. If the seeded candidate list is short, add up to five features found in source: commands, tools, routes, and docs. Update `features/README.md` so each feature file is linked once by bare file name, with no dead or duplicate entries.

```sh
ls .omp/skills/verify/features
```

For each feature file, read the source and write an H1 title, a one-line summary, and exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with omp-verify`, `Gotchas`. State the sub-features as bullets and the user's real entry point. Put preconditions first: the first top-level bullet under `Driving it with omp-verify` is `- Preconditions:` with at least one nested `- ` bullet. Then write numbered steps as `- Step <n>: <action>` with one nested `- Command:` and one nested `- Result:`. The command is one inline code span starting with `omp-verify ` and gives the real command; the result states the observable result. Steps number from 1 in order, with no gaps and no duplicates.

Placeholders in commands are only `<run-id>` and `<repo>`. Do not use shell expansion or operators. Never weaken a journey: a missing precondition makes the journey fail and goes into `Gotchas`. Driving steps never launch, stop, clean up, or prove; `proof run` owns those phases.

Observable result: every feature file has the four H2 sections and the driving grammar, rewritten from source with real commands and results.

6. Check the feature map.

```sh
omp-verify map check
```

Observable result: exit 0 with `data.ok: true`, the index ok, and every feature ok. Otherwise exit 1 `check_failed`; fix each problem listed in `error.context` at its `<file>:<line>` from `error.fix`, then rerun.

7. Prove the skill once end to end.

```sh
omp-verify proof run --dry-run
omp-verify proof run
```

Read the plan from `proof run --dry-run` and confirm the phases and commands. Then run `omp-verify proof run`.

Observable result: exit 0 with `data.proven` set to an object carrying `runId`, `runIds`, `feature`, `at`, and `driverVersion`.

If `proof run` exits 1, read `error.fix` and the failed phase, then inspect the run log:

```sh
omp-verify evidence --run <run-id>
```

Fix the feature map or config, never product code, and rerun. After three failed proofs, stop and report the last failure to the owner. The skill stays a draft.

8. Confirm the proof survived cleanup.

```sh
omp-verify evidence --run <proven.runId>
```

Observable result: `data.cleaned` is `true`, and `data.files` holds `events.jsonl` and `summary.json`. Read `.omp/skills/verify/config.json` and confirm `proven` is non-null. If either check fails, return to step 7.

9. Hand over. List the files written under `.omp/skills/verify/`, the proven feature, the evidence directory, and every feature not yet proven live. Point the owner to the maintain mode, `maintain-verify` (Slice 4), for the rest.

```sh
git status --short .omp/skills/verify
```

Observable result: the hand-over report names those items and lists any stand-in differences. Never commit or push unless the owner asked.

## Rules

- Interview the repo, not the owner. Read code, manifests, and docs first. Ask the owner only for a fact the repo cannot show.
- A skill never executed is a draft. Hand over only after `proof run` records `proven`.
- Clean up only through `omp-verify cleanup` or `omp-verify omp stop`. Never kill processes by name.
- Evidence lives under `$OMP_VERIFY_HOME`. Cite it by path; keep it out of the repo worktree.
- Never read or copy credential files. Credentials reach the isolated profile only through omp's own login or environment keys.
- Fix the map or config when a proof fails, never product code.

## Stand-in proof

When the proof ran against an override model or a sample input that the real target will not use, list each difference in the hand-over as unverified.
