# omp-verify

The `omp-verify` CLI, run from this checkout through the `bin/omp-verify` launcher.

## Sub-features

- `version`
- `detect`
- `map check`

## How to get to it (user POV)

Run `bin/omp-verify <command>` from a checkout with its dependencies installed, or `omp-verify <command>` once the package is installed. Every command prints one JSON object on stdout.

## Driving it with omp-verify

- Preconditions:
  - `npm ci` has run in `<repo>`.
  - `OMP_VERIFY_NODE` names a Node binary that satisfies `engines`, by absolute path or by a name on an absolute `PATH` entry, or the first `node` on `PATH` does.
- Step 1: Run `version` from this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- <repo>/bin/omp-verify version`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)
- Step 2: Run `detect` on this repo from this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- <repo>/bin/omp-verify detect --repo <repo>`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)
- Step 3: Check this feature map with this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- <repo>/bin/omp-verify map check --map <repo>/.omp/skills/verify/features`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)

## Gotchas

- Without `npm ci`, the launcher cannot load `tsx` and every step fails.
- With a Node binary outside `engines`, the steps are unsupported; set `OMP_VERIFY_NODE`.
- `cli run` starts the command in a scratch directory. A relative `OMP_VERIFY_NODE` path, or a name found through a relative `PATH` entry, resolves from that directory, not from the checkout. Use an absolute path, or a name on an absolute `PATH` entry.
- `cli run` gives the child a scrubbed environment with a scratch `HOME`; only `--pass-env` adds `OMP_VERIFY_NODE`.
- The outer `omp-verify` is the one on `PATH`; only the command after `--` exercises this checkout.
- `maintain run` on this repo also launches an omp run for this feature, so it needs omp to list `launch.model`, although no step prompts it. The `cli run` steps alone do not.
- The `omp` lanes, `proof run` and `maintain run` of this checkout are not driven here; `npm run check` covers them with a fake omp.
