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

test("Story 11: summarizeOmpRun takes endedAt from the last cleanup event when omp never exited", () => {
  const events: OmpEvent[] = [
    { type: "cleanup", at: "2026-01-01T00:00:05.000Z", seq: 1, stopped: [], skipped: [] },
    { type: "cleanup", at: "2026-01-01T00:00:09.000Z", seq: 2, stopped: [], skipped: [] },
  ];
  const summary = summarizeOmpRun(makeState(), events, "0.1.0");
  assert.equal(summary.endedAt, "2026-01-01T00:00:09.000Z");
  assert.equal(summary.passed, false);
});
