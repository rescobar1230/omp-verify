# maintain-verify

The `maintain-verify` skill re-checks a proven verify skill and ends in one outcome. This journey checks that a driven omp session loads the skill from this checkout.

## Sub-features

- Skill discovery from `skills/maintain-verify/SKILL.md`
- Reading it through `skill://maintain-verify`

## How to get to it (user POV)

In an omp session with the skill linked into a discovered skills directory, ask for the task in the skill's description, or read `skill://maintain-verify`.

## Driving it with omp-verify

- Preconditions:
  - Run launched with `omp-verify omp launch`; its run id is `<run-id>`.
  - `DEEPSEEK_API_KEY` is set for the model in `config.json`.
- Step 1: Ask the session to read the skill and nothing else
  - Command: `omp-verify omp prompt --run <run-id> -- "Call the read tool once with path skill://maintain-verify and no line selector. Do not follow the skill, do not call any other tool, and reply done."`
  - Result: exit 0; `data.status` is `completed`
- Step 2: Assert the skill was read without a tool error
  - Command: `omp-verify omp tools --run <run-id> --expect-called read --expect-args '{"path":"skill://maintain-verify"}' --expect-no-error`
  - Result: exit 0; assertions `tools: called read with {"path":"skill://maintain-verify"}` and `tools: no error` passed

## Gotchas

- The journey does not run the skill's steps: they need a target repo with a proven verify skill, and `maintain run` launches further omp runs. No command here asserts that behaviour.
- It needs `DEEPSEEK_API_KEY` and network access; without either, step 1 fails.
- Step 1 spends money, up to `launch.maxCostUsd` plus the request in flight.
- The driven omp inherits the caller's environment; see Credentials in SKILL.md.
- The model chooses the tool call, so step 2 fails if it reads another path or adds a selector.
