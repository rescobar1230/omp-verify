# maintain-verify

The `maintain-verify` skill re-checks a proven verify skill and ends in one outcome. This journey asks a driven omp session to read the skill and run one read-only command the skill names, then checks that matching tool calls were recorded in the main session.

## Sub-features

- Skill discovery from `skills/maintain-verify/SKILL.md`
- Reading it through `skill://maintain-verify`
- The `omp-verify map check --help` command in its step 3

## How to get to it (user POV)

In an omp session with the skill linked into a discovered skills directory, ask for the task in the skill's description, or read `skill://maintain-verify`.

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - `DEEPSEEK_API_KEY` is set and omp lists the `launch.model` of `config.json`.
  - `omp-verify` is on `PATH`.
- Step 1: Ask the session to read the skill and run its map check help command
  - Command: `omp-verify omp prompt --run <run-id> -- "Call the read tool once with path skill://maintain-verify and no line selector. Then call the bash tool once with exactly the map check command that step 3 of that file gives with the --help flag. Call no other tool, then reply done."`
  - Result: exit 0 (a turn that ends with a status other than `completed` exits non-zero)
- Step 2: Assert a matching recorded call per tool and no call marked as an error
  - Command: `omp-verify omp tools --run <run-id> --expect-called read --expect-args '{"path":"skill://maintain-verify"}' --expect-called bash --expect-args '{"command":"omp-verify map check --help"}' --expect-no-error`
  - Result: exit 0; assertions `tools: called read with {"path":"skill://maintain-verify"}`, `tools: called bash with {"command":"omp-verify map check --help"}` and `tools: no error` passed

## Gotchas

- The skill's other steps are not run: they need a target repo with a proven verify skill, and `maintain run` launches further omp runs when that repo's surface is `omp-extension` or `omp-skill`. No command here asserts that behaviour.
- The launch fails when omp does not list `launch.model`; the prompt needs `DEEPSEEK_API_KEY` and network access.
- `omp launch` refuses a control socket path (`<OMP_VERIFY_HOME>/runs/<run-id>/host.sock`) over 107 bytes, and `doctor` does not check this. Set `OMP_VERIFY_HOME` to a shorter directory outside the checkout.
- `omp launch`, `doctor --run` and `cleanup` identify the run's processes through Linux `/proc/<pid>/stat`. When it cannot be read, `doctor --run` can report a live process as not alive, and `cleanup` can refuse the run or leave a process running. Run `omp stop` before `cleanup`; see [Cleanup](../SKILL.md#cleanup).
- The session's `omp-verify` is the one on `PATH`, not this checkout's launcher.
- Step 1 spends money, up to `launch.maxCostUsd` plus the request in flight.
- The driven omp inherits the caller's environment; see Credentials in SKILL.md.
- The model chooses the tool calls, so step 2 fails when no recorded main-session `read` call has that path (a line selector makes it differ), or no `bash` call has that command text.
- Step 2 needs only one match per tool and checks the listed arguments only. It does not prove that a matched call completed, ignores subagent calls, and allows extra calls with other arguments. `no error` fails on a main-session call marked `isError: true`, and on any log that holds an `evidence_truncated` event.
