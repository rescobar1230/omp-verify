# omp-verify

The `omp-verify` CLI, run from this checkout through the `bin/omp-verify` launcher.

## Sub-features

- `version`
- `detect`
- `map check`

## How to get to it (user POV)

Run `bin/omp-verify <command>` from a checkout with its dependencies installed, or `omp-verify <command>` when a symlink to that launcher is on `PATH`. Every command prints one JSON object on stdout.

## Driving it with omp-verify

- Preconditions:
  - `npm ci --include=dev` has run in `<repo>`.
  - The Node binary the launcher picks satisfies `engines` and runs inside `cli run`: `OMP_VERIFY_NODE` when set and non-empty, otherwise the first `node` on `PATH`.
- Step 1: Run `version` from this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- "<repo>/bin/omp-verify" version`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)
- Step 2: Run `detect` on this repo from this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- "<repo>/bin/omp-verify" detect --repo "<repo>"`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)
- Step 3: Check this feature map with this checkout
  - Command: `omp-verify cli run --pass-env OMP_VERIFY_NODE --expect-exit 0 -- "<repo>/bin/omp-verify" map check --map "<repo>/.omp/skills/verify/features"`
  - Result: exit 0; the checkout's command exited 0 (`--expect-exit 0`)

## Gotchas

- Without dev dependencies, the launcher cannot load `tsx` and every step fails. See [Prerequisites](../SKILL.md#prerequisites).
- Each step creates its own run. Keep all three run ids for [Cleanup](../SKILL.md#cleanup); `omp stop` refuses them.
- Known defect: a packed install without dev dependencies fails on every command, because the launcher loads `tsx`, which `package.json` lists only under `devDependencies`. Use a checkout.
- With a Node binary outside `engines`, the steps are unsupported; set `OMP_VERIFY_NODE`.
- `cli run` starts the command in a scratch directory, so relative paths resolve from there, not from the checkout. This covers a relative `OMP_VERIFY_NODE` path, and a relative `PATH` entry used to find the `OMP_VERIFY_NODE` name or the fallback `node`. Use an absolute path, or a name on an absolute `PATH` entry.
- A `node` that is a version-manager shim can fail under the scratch `HOME` and scrubbed environment; point `OMP_VERIFY_NODE` at the real binary.
- `cli run` gives the child a scrubbed environment with a scratch `HOME`; `OMP_VERIFY_NODE` reaches it only through `--pass-env` or `--env`.
- The outer `omp-verify` is the one on `PATH`; only the command after `--` exercises this checkout.
- `maintain run` on this repo also launches an omp run for this feature, although no step prompts it. That launch needs omp to list `launch.model` and a control socket path of at most 107 bytes (else set `OMP_VERIFY_HOME` to a shorter directory outside the checkout). The launch, `doctor` and `cleanup` phases of that run read Linux `/proc/<pid>/stat`. If the launch cannot read it, the launch still succeeds, but `cleanup` later refuses the run because no start time was recorded. The `cli run` steps alone need none of these.
- The `omp` lanes, `proof run` and `maintain run` of this checkout are not driven here; `npm run check` covers them with a fake omp.
