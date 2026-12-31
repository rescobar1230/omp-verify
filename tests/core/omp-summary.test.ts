import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeOmpRun, type OmpEvent } from "../../src/core/omp-summary.ts";
import type { RunState } from "../../src/core/run-store.ts";

function makeState(): RunState {
  return {
    runId: "ov-1",
    kind: "omp",
    createdAt: "2026-01-01T00:00:00.000Z",
    scratchDir: "/runs/ov-1/scratch",
    evidenceDir: "/runs/ov-1/evidence",
    pids: [],
    tmux: null,
    profile: "/profiles/omp-verify-ov-1",
    omp: {
      lane: "rpc",
      bin: "/fake/omp",
      version: "19.4.0",
      args: [],
      profileName: "omp-verify-ov-1",
      socket: "/runs/ov-1/host.sock",
      extensions: [],
    },
  };
}

test("Story 1: summarizeOmpRun builds a passing omp summary from the event log", () => {
  const events: OmpEvent[] = [
    { type: "rpc_out", at: "2026-01-01T00:00:01.000Z", seq: 1, frame: { type: "ready" } },
    {
      type: "assertion",
      at: "2026-01-01T00:00:02.000Z",
      seq: 2,
      name: "check",
      passed: true,
      detail: "ok",
    },
    {
      type: "omp_exit",
      at: "2026-01-01T00:00:03.000Z",
      seq: 3,
      code: 0,
      signal: null,
    },
  ];
  assert.deepEqual(summarizeOmpRun(makeState(), events, "0.1.0"), {
    runId: "ov-1",
    driver: "omp",
    driverVersion: "0.1.0",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:03.000Z",
    commands: [],
    assertions: [{ name: "check", passed: true, detail: "ok" }],
    passed: true,
    ompVersion: "19.4.0",
    model: null,
    spendUsd: null,
  });
});

test("Story 3: summarizeOmpRun maps prompt command exitCode and timedOut", () => {
  const events: OmpEvent[] = [
    {
      type: "command",
      at: "2026-01-01T00:00:01.000Z",
      seq: 1,
      command: "prompt",
      promptId: "p1",
      status: "completed",
      sessionSettled: true,
      exitCode: 0,
    },
    {
      type: "command",
      at: "2026-01-01T00:00:02.000Z",
      seq: 2,
      command: "prompt",
      promptId: "p2",
      status: null,
      sessionSettled: false,
      exitCode: 1,
    },
    {
      type: "prompt_timeout",
      at: "2026-01-01T00:00:02.500Z",
      seq: 3,
      promptId: "p2",
      waitedFor: "session_settled",
    },
    {
      type: "command",
      at: "2026-01-01T00:00:03.000Z",
      seq: 4,
      command: "prompt",
      promptId: "p3",
      status: "completed",
      sessionSettled: true,
    },
    {
      type: "command",
      at: "2026-01-01T00:00:04.000Z",
      seq: 5,
      command: "prompt",
      promptId: "p4",
      status: null,
      sessionSettled: true,
    },
    {
      type: "command",
      at: "2026-01-01T00:00:05.000Z",
      seq: 6,
      command: "prompt",
      promptId: "p5",
      status: "aborted",
      sessionSettled: true,
    },
    {
      type: "omp_exit",
      at: "2026-01-01T00:00:09.000Z",
      seq: 7,
      code: 0,
      signal: null,
    },
  ];
  const summary = summarizeOmpRun(makeState(), events, "0.1.0");
  assert.deepEqual(summary.commands, [
    { command: "prompt", exitCode: 0, timedOut: false },
    { command: "prompt", exitCode: 1, timedOut: true },
    { command: "prompt", exitCode: 0, timedOut: false },
    { command: "prompt", exitCode: 1, timedOut: false },
    { command: "prompt", exitCode: 1, timedOut: false },
  ]);
});

test("Story 1: summarizeOmpRun fails a nonzero exit, a failed assertion, or a missing exit", () => {
  const nonzero = summarizeOmpRun(
    makeState(),
    [
      {
        type: "omp_exit",
        at: "2026-01-01T00:00:04.000Z",
        code: 2,
        signal: null,
      },
    ],
    "0.1.0",
  );
  assert.equal(nonzero.passed, false);
  assert.equal(nonzero.endedAt, "2026-01-01T00:00:04.000Z");
  assert.equal(nonzero.ompVersion, "19.4.0");
  assert.equal(nonzero.model, null);
  assert.equal(nonzero.spendUsd, null);

  const failedAssertion = summarizeOmpRun(
    makeState(),
    [
      { type: "assertion", at: "2026-01-01T00:00:02.000Z", name: "x", passed: false },
      { type: "omp_exit", at: "2026-01-01T00:00:03.000Z", code: 0, signal: null },
    ],
    "0.1.0",
  );
  assert.equal(failedAssertion.passed, false);
  assert.equal("detail" in failedAssertion.assertions[0]!, false);

  const missingExit = summarizeOmpRun(makeState(), [], "0.1.0");
  assert.equal(missingExit.passed, false);
  assert.equal(missingExit.endedAt, null);
  assert.deepEqual(missingExit.assertions, []);
});

test("Story 9: summarizeOmpRun takes the last spend value and one failed assertion per distinct cap_hit", () => {
  const events: OmpEvent[] = [
    { type: "spend", at: "2026-01-01T00:00:01.000Z", seq: 1, spendUsd: 0.12 },
    { type: "spend", at: "2026-01-01T00:00:02.000Z", seq: 2, spendUsd: 0.51 },
    { type: "cap_hit", at: "2026-01-01T00:00:03.000Z", seq: 3, cap: "time", by: "driver" },
    { type: "cap_hit", at: "2026-01-01T00:00:04.000Z", seq: 4, cap: "cost", spendUsd: 0.51 },
    { type: "cap_hit", at: "2026-01-01T00:00:05.000Z", seq: 5, cap: "time", by: "omp" },
    { type: "omp_exit", at: "2026-01-01T00:00:06.000Z", seq: 6, code: 0, signal: null },
  ];
  const summary = summarizeOmpRun(makeState(), events, "0.1.0");
  assert.equal(summary.spendUsd, 0.51);
  assert.deepEqual(summary.assertions, [
    { name: "cap: time", passed: false },
    { name: "cap: cost", passed: false },
  ]);
  assert.equal(summary.passed, false);

  const nullLastSpend = summarizeOmpRun(
    makeState(),
    [
      { type: "spend", at: "2026-01-01T00:00:01.000Z", seq: 1, spendUsd: 0.12 },
      { type: "spend", at: "2026-01-01T00:00:02.000Z", seq: 2, spendUsd: null },
      { type: "omp_exit", at: "2026-01-01T00:00:03.000Z", seq: 3, code: 0, signal: null },
    ],
    "0.1.0",
  );
  assert.equal(nullLastSpend.spendUsd, null);
  assert.deepEqual(nullLastSpend.assertions, []);
  assert.equal(nullLastSpend.passed, true);
});

function makeTmuxState(): RunState {
  const state = makeState();
  state.tmux = { socket: "omp-verify-ov-1", window: "ov-1" };
  state.omp = {
    lane: "tmux",
    bin: "/fake/omp",
    version: "19.4.0",
    args: [],
    profileName: "omp-verify-ov-1",
    socket: null,
    extensions: [],
  };
  return state;
}

test("Story 8: summarizeOmpRun judges a tmux run by its recorded assertions only", () => {
  const failed = summarizeOmpRun(
    makeTmuxState(),
    [{ type: "assertion", at: "2026-01-01T00:00:01.000Z", seq: 1, name: "screen: x", passed: false }],
    "0.1.0",
  );
  assert.equal(failed.passed, false);

  const passed = summarizeOmpRun(
    makeTmuxState(),
    [
      { type: "assertion", at: "2026-01-01T00:00:01.000Z", seq: 1, name: "screen: x", passed: true },
      {
        type: "omp_exit",
        at: "2026-01-01T00:00:02.000Z",
        seq: 2,
        code: null,
        signal: null,
        lane: "tmux",
        paneExited: true,
      },
    ],
    "0.1.0",
  );
  assert.equal(passed.passed, true);

  const none = summarizeOmpRun(makeTmuxState(), [], "0.1.0");
  assert.equal(none.passed, true);

  const capped = summarizeOmpRun(
    makeTmuxState(),
    [
      { type: "assertion", at: "2026-01-01T00:00:01.000Z", seq: 1, name: "screen: x", passed: true },
      { type: "cap_hit", at: "2026-01-01T00:00:02.000Z", seq: 2, cap: "time", by: "omp" },
    ],
    "0.1.0",
  );
  assert.equal(capped.passed, false);
  assert.deepEqual(capped.assertions, [
    { name: "screen: x", passed: true },
    { name: "cap: time", passed: false },
  ]);

  const rpcMissingExit = summarizeOmpRun(makeState(), [], "0.1.0");
  assert.equal(rpcMissingExit.passed, false);
  const rpcExitZero = summarizeOmpRun(
    makeState(),
    [{ type: "omp_exit", at: "2026-01-01T00:00:01.000Z", seq: 1, code: 0, signal: null }],
    "0.1.0",
  );
  assert.equal(rpcExitZero.passed, true);
});

test("Story 11: summarizeOmpRun takes endedAt from the last cleanup event when omp never exited", () => {
  const events: OmpEvent[] = [
    { type: "cleanup", at: "2026-01-01T00:00:05.000Z", seq: 1, stopped: [], skipped: [] },
    { type: "cleanup", at: "2026-01-01T00:00:09.000Z", seq: 2, stopped: [], skipped: [] },
  ];
  const summary = summarizeOmpRun(makeState(), events, "0.1.0");
  assert.equal(summary.endedAt, "2026-01-01T00:00:09.000Z");
  assert.equal(summary.passed, false);
});

test("Story 5: summarizeOmpRun names the cut of a truncated log and still passes", () => {
  const events: OmpEvent[] = [
    {
      type: "evidence_truncated",
      at: "2026-01-01T00:00:01.000Z",
      seq: 7,
      maxLogBytes: 1000,
      logBytes: 990,
    },
    { type: "omp_exit", at: "2026-01-01T00:00:02.000Z", seq: 8, code: 0, signal: null },
  ];
  const summary = summarizeOmpRun(makeState(), events, "0.1.0");
  assert.deepEqual(summary.evidenceTruncated, { seq: 7, maxLogBytes: 1000 });
  assert.equal(summary.passed, true);
});
