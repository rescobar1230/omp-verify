---
name: verify
description: Use to verify a change to omp-verify live before review (its shipped skills and CLI launcher).
---

# Verify omp-verify

Run every command from the repo root. The skill is proven when `proven` in `config.json` is non-null; only `omp-verify proof run` sets it.

## Prerequisites

```sh
npm ci --include=dev
omp-verify doctor
omp-verify version
```

- Keep `--include=dev`: plain `npm ci` can exit 0 and omit dev dependencies, for example with `NODE_ENV=production`.
- The `omp-verify` on `PATH` drives the runs; its version must equal `driver.version` in `config.json`.
- Node must satisfy `engines` in `package.json`; `OMP_VERIFY_NODE` names a matching binary when the default `node` does not.
- `launch.model` is a DeepSeek model, so `DEEPSEEK_API_KEY` must be set.

## Credentials

A driven omp inherits the caller's whole environment. Unset every credential the model does not need before `proof run`, `maintain run` or `omp launch`, for example `env -u GH_TOKEN omp-verify proof run`.

## Spend

Every `omp prompt` spends money. `launch.maxCostUsd` caps one launch, and the request in flight can overshoot the cap.

## Launch

```sh
omp-verify omp launch
```

The launch copies `skills/create-verify` and `skills/maintain-verify` from this checkout into the run's scratch project.

## Doctor

```sh
omp-verify doctor --run <run-id>
```

## Drive

Feature map index: [features/README.md](features/README.md).

A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.

## Evidence

```sh
omp-verify evidence --run <run-id>
```

## Cleanup

`<run-id>` names only the latest run. Keep every run id a manual drive creates, and run `cleanup` on each. `cleanup` works on omp and `cli` runs.

For omp runs only, stop omp first:

```sh
omp-verify omp stop --run <run-id>
```

Then, for every run:

```sh
omp-verify cleanup --run <run-id>
```
