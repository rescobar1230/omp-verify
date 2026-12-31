# omp-verify

Shared verification toolkit for omp and CLI surfaces. Every command prints one JSON object on stdout and puts human text on stderr.

## Development

- Runtime: Node 26 (see `.node-version`, `engines`). Use the pinned toolchain.
- Install: `npm ci`
- Check: `npm run check` (typecheck, then tests)
- Typecheck: `npm run typecheck`
- Test: `npm test`

## Layout

- `bin/omp-verify`: POSIX sh launcher that resolves its own path and runs `src/cli/main.ts` through Node and tsx. It runs `$OMP_VERIFY_NODE` when set, else the first `node` on `PATH`, so a host whose default Node is outside `engines` can point it at a Node 26 binary.
- `src/core/`: host-free rules and state (`errors.ts`, `config.ts`, `maintain.ts` for maintain report and outcome rules).
- `src/cli/`: control CLI front door (`main.ts`, `output.ts`, `help.ts`, `registry.ts`, `commands/`).
- `src/drivers/<kind>/`: surface adapters (`src/drivers/cli/` holds the CLI driver; `src/drivers/omp/` holds the omp RPC frame decoder, isolation argument/env builder, run host, host socket client, binary resolver and evidence record helpers).
- omp isolation: every launch passes `--profile`, `--no-extensions`/`-e`, `--no-rules`, `--no-context-files`, `--config <runDir>/omp-isolation.yml` and `--cwd <scratch>`.
- `src/drivers/tmux/`: tmux lane adapter (server per run, keys, pane capture, settle loop).
- `src/drivers/process/`: process helpers. `proc-identity.ts` reads `/proc/<pid>/stat` field 22 for the recorded start time; this is Linux-only.
- `src/drivers/repo/`: repo file reads and writes for the generator.
- `skills/create-verify/`: generator skill.
- `skills/maintain-verify/`: maintain skill.
- `tests/`: tests and shared helpers.
- `tests/fakes/`: scripted fake omp executable and JSON scenarios for Seam A (`--omp-bin tests/fakes/fake-omp`).
- `tests/fixtures/`: fixture repos and maps written at test time.

## Test tiers

- Acceptance tests live in `tests/acceptance/` and spawn `bin/omp-verify` as a subprocess, asserting stdout JSON and exit codes.
- Rule tests live in `tests/core/` and cover pure rules such as config discovery and version pin comparison.
- Live smoke checks against real omp are manual acceptance checks recorded in `docs/verification/`.

Tests use `node:test` and `node:assert/strict`. Every test sets `OMP_VERIFY_HOME` and `OMP_VERIFY_PROFILES_DIR` to temp directories. `OMP_VERIFY_BACKSTOP_GRACE_SEC` is a test seam that overrides the run host's 30 s wall-clock backstop grace when set to a positive finite number.

## References

- Domain vocabulary: `GLOSSARY.md`
- Architecture decisions: `docs/adr/`

## Rules

| rule | enforcer | first occurrence |
| --- | --- | --- |
| A test waits with `waitUntil` from `tests/helpers.ts` for a process exit that the command does not promise. | judgement | 5e515f3 |
