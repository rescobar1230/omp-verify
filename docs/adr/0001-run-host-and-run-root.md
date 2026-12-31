# ADR 0001: Run host and run root

## Status

Accepted.

## Context

Verification runs need a durable place for state and evidence outside any repository worktree, and several separate CLI calls must drive one live omp instance.

## Decision

- **Run root (D4):** The run root is `$OMP_VERIFY_HOME`, defaulting to `~/.omp/agent/omp-verify/`. Each run lives at `<root>/runs/<run-id>/` with `state.json`, `scratch/` (cwd and scratch project), and `evidence/` (`events.jsonl`, `summary.json`, `panes/`). A run id is `ov-<UTC yyyymmddHHMMss>-<6 lowercase hex>` and also names the omp profile (`omp-verify-<run-id>`) and tmux socket/window. Evidence stays outside repository worktrees so it never changes a `candidate_identity`. Tests set `OMP_VERIFY_HOME` to a temp directory.
- **Run host (D7):** `omp launch` starts a detached run host (a Node process of this package) that owns the omp RPC child, logs its frames to `evidence/events.jsonl` up to the log limit below, and serves later commands (`omp prompt`, `omp state`, `omp stop`) over a Unix socket at `<run>/host.sock`. `omp tools` and `omp subagents` read the evidence log. Host and omp PIDs and process-group ids are recorded in `state.json`; cleanup signals only those recorded processes. A `message_update` frame, at the top level or inside a `subagent_event`, is stored without the copies of the whole message so far (`message` and `assistantMessageEvent.partial`). Only when the host removes at least one of them does the event carry `reduced: true` beside `frame`. A socket waiter registered before the frame and pending requests still get the full frame. Every other stored frame is stored as received. A frame missing from a truncated log does not show that omp never sent it.
- **Log limit:** `launch.maxLogBytes` in a repo's verify config bounds `evidence/events.jsonl`, counted in UTF-8 bytes, newlines included; the default is 67,108,864. Only bulk evidence is limited: `malformed_frame` events, `ui_presentation` events and `rpc_out` events that are not always stored. Every other event is always stored, including `rpc_out` events for `ready`, `prompt_result`, `session_settled`, a `response` to a request the host is waiting on, and an `extension_error` received before the host is ready. When a bulk event would take the log past the limit, the host writes one `evidence_truncated` event in its place (`seq`, `maxLogBytes`, `logBytes`), rebuilds `summary.json`, and stores no later bulk event, so always-stored events may take the file past the limit. A bulk event whose line is too long to be one string could not be read back, so it truncates the log under any limit. A dropped event still uses its `seq` and still reaches live waiters and pending requests. The limit is not a cap: it does not stop the run, and the summary's `passed` rule does not change.

## Consequences

Every CLI call can be a fresh process while one run keeps a single live omp under it. Tests isolate all run state by pointing `OMP_VERIFY_HOME` at a temp directory.
