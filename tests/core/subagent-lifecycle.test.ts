import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyError } from "../../src/core/errors.ts";
import type { OmpEvent } from "../../src/core/omp-summary.ts";
import {
  checkSubagentExpectations,
  collectSubagents,
  parseSubagentExpectation,
  type SubagentRecord,
} from "../../src/core/subagent-lifecycle.ts";

function rpcFrame(
  seq: number,
  at: string,
  frame: Record<string, unknown>,
): OmpEvent {
  return { type: "rpc_out", at, seq, frame };
}

test("Story 5: collectSubagents maps spawned from the parent task tool_execution_start and keeps sent statuses", () => {
  const events: OmpEvent[] = [
    rpcFrame(1, "2026-01-01T00:00:01.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-task-1",
      toolName: "task",
      args: { agent: "worker" },
    }),
    rpcFrame(2, "2026-01-01T00:00:02.000Z", {
      type: "subagent_lifecycle",
      payload: {
        id: "reviewer-1",
        agent: "reviewer",
        parentToolCallId: "call-task-1",
        detached: false,
        agentSource: "local",
        status: "started",
        sessionFile: "/sessions/reviewer.jsonl",
        index: 1,
      },
    }),
    rpcFrame(3, "2026-01-01T00:00:03.000Z", {
      type: "subagent_lifecycle",
      payload: {
        id: "worker-1",
        agent: "worker",
        parentToolCallId: "call-task-1",
        detached: false,
        agentSource: "local",
        status: "started",
        sessionFile: "/sessions/worker.jsonl",
        index: 0,
      },
    }),
    rpcFrame(4, "2026-01-01T00:00:04.000Z", {
      type: "subagent_lifecycle",
      payload: { id: 42, status: "started" },
    }),
    rpcFrame(5, "2026-01-01T00:00:05.000Z", {
      type: "subagent_lifecycle",
      payload: {
        id: "worker-1",
        status: "waiting",
        sessionFile: "/sessions/worker-moved.jsonl",
        detached: true,
      },
    }),
    rpcFrame(6, "2026-01-01T00:00:06.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "reviewer-1", status: "aborted" },
    }),
    rpcFrame(7, "2026-01-01T00:00:07.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "worker-1", status: "completed" },
    }),
  ];

  const result = collectSubagents(events);
  assert.deepEqual(result, {
    subagents: [
      {
        id: "worker-1",
        agent: "worker",
        index: 0,
        parentToolCallId: "call-task-1",
        detached: true,
        sessionFile: "/sessions/worker-moved.jsonl",
        status: "completed",
        lifecycle: [
          { status: "spawned", at: "2026-01-01T00:00:01.000Z", seq: 1 },
          { status: "started", at: "2026-01-01T00:00:03.000Z", seq: 3 },
          { status: "waiting", at: "2026-01-01T00:00:05.000Z", seq: 5 },
          { status: "completed", at: "2026-01-01T00:00:07.000Z", seq: 7 },
        ],
      },
      {
        id: "reviewer-1",
        agent: "reviewer",
        index: 1,
        parentToolCallId: "call-task-1",
        detached: false,
        sessionFile: "/sessions/reviewer.jsonl",
        status: "aborted",
        lifecycle: [
          { status: "spawned", at: "2026-01-01T00:00:01.000Z", seq: 1 },
          { status: "started", at: "2026-01-01T00:00:02.000Z", seq: 2 },
          { status: "aborted", at: "2026-01-01T00:00:06.000Z", seq: 6 },
        ],
      },
    ],
    progressFrames: {},
  });
});

test("Story 5: collectSubagents falls back to the first lifecycle frame for spawned when no parent task call matches", () => {
  const events: OmpEvent[] = [
    rpcFrame(4, "2026-01-01T00:00:04.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-other",
      toolName: "task",
      args: {},
    }),
    rpcFrame(5, "2026-01-01T00:00:05.000Z", {
      type: "subagent_lifecycle",
      payload: {
        id: "nested-1",
        parentToolCallId: "call-missing",
        status: "started",
      },
    }),
    rpcFrame(8, "2026-01-01T00:00:08.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "nested-1", status: "completed" },
    }),
  ];

  assert.deepEqual(collectSubagents(events), {
    subagents: [
      {
        id: "nested-1",
        agent: null,
        index: null,
        parentToolCallId: "call-missing",
        detached: null,
        sessionFile: null,
        status: "completed",
        lifecycle: [
          { status: "spawned", at: "2026-01-01T00:00:05.000Z", seq: 5 },
          { status: "started", at: "2026-01-01T00:00:05.000Z", seq: 5 },
          { status: "completed", at: "2026-01-01T00:00:08.000Z", seq: 8 },
        ],
      },
    ],
    progressFrames: {},
  });
});

test("Story 5: collectSubagents counts progress frames, ignores subagent_event, and orders by index then id", () => {
  const events: OmpEvent[] = [
    rpcFrame(1, "2026-01-01T00:00:01.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-task-1",
      toolName: "task",
      args: {},
    }),
    rpcFrame(2, "2026-01-01T00:00:02.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "b-2", agent: "b", parentToolCallId: "call-task-1", status: "started", index: 1 },
    }),
    rpcFrame(3, "2026-01-01T00:00:03.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "a-1", agent: "a", parentToolCallId: "call-task-1", status: "started", index: 1 },
    }),
    rpcFrame(4, "2026-01-01T00:00:04.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "z-0", agent: "z", parentToolCallId: "call-task-1", status: "started", index: 0 },
    }),
    rpcFrame(5, "2026-01-01T00:00:05.000Z", {
      type: "subagent_lifecycle",
      payload: { id: "m", agent: "m", parentToolCallId: "call-task-1", status: "started" },
    }),
    rpcFrame(10, "2026-01-01T00:00:10.000Z", {
      type: "subagent_progress",
      payload: { id: "a-1", toolName: "read" },
    }),
    rpcFrame(11, "2026-01-01T00:00:11.000Z", {
      type: "subagent_progress",
      payload: { id: "a-1", toolName: "edit" },
    }),
    rpcFrame(12, "2026-01-01T00:00:12.000Z", {
      type: "subagent_progress",
      payload: { id: "z-0", toolName: "bash" },
    }),
    rpcFrame(13, "2026-01-01T00:00:13.000Z", {
      type: "subagent_progress",
      payload: { toolName: "no-id" },
    }),
    rpcFrame(14, "2026-01-01T00:00:14.000Z", {
      type: "subagent_event",
      payload: { id: "a-1", event: { type: "message_end" } },
    }),
  ];

  const result = collectSubagents(events);
  assert.deepEqual(
    result.subagents.map((subagent) => subagent.id),
    ["z-0", "a-1", "b-2", "m"],
  );
  assert.deepEqual(result.progressFrames, { "a-1": 2, "z-0": 1 });
  assert.deepEqual(
    result.subagents.map((subagent) => subagent.lifecycle.map((entry) => entry.status)),
    [
      ["spawned", "started"],
      ["spawned", "started"],
      ["spawned", "started"],
      ["spawned", "started"],
    ],
  );
});

test("Story 5: parseSubagentExpectation parses status, order, and none-running expectations", () => {
  assert.deepEqual(parseSubagentExpectation("--expect", "worker=completed"), {
    kind: "status",
    target: "worker",
    status: "completed",
  });
  assert.deepEqual(
    parseSubagentExpectation("--expect-order", "worker:aborted,reviewer:started"),
    {
      kind: "order",
      steps: [
        { target: "worker", status: "aborted" },
        { target: "reviewer", status: "started" },
      ],
    },
  );
  assert.deepEqual(
    parseSubagentExpectation(
      "--expect-order",
      "worker:started,reviewer:started,tester:completed",
    ),
    {
      kind: "order",
      steps: [
        { target: "worker", status: "started" },
        { target: "reviewer", status: "started" },
        { target: "tester", status: "completed" },
      ],
    },
  );
  assert.deepEqual(parseSubagentExpectation("--expect-none-running", true), {
    kind: "none_running",
  });
});

test("Story 5: parseSubagentExpectation rejects malformed values as usage errors naming the value and format", () => {
  const cases: Array<{
    flag: "--expect" | "--expect-order";
    value: string | true;
    format: string;
  }> = [
    { flag: "--expect", value: "worker", format: "<id-or-agent>=<status>" },
    { flag: "--expect", value: "=completed", format: "<id-or-agent>=<status>" },
    { flag: "--expect", value: "worker=", format: "<id-or-agent>=<status>" },
    { flag: "--expect", value: true, format: "<id-or-agent>=<status>" },
    {
      flag: "--expect-order",
      value: "worker:completed",
      format: "<a>:<status>,<b>:<status>",
    },
    {
      flag: "--expect-order",
      value: "worker:completed,reviewer",
      format: "<a>:<status>,<b>:<status>",
    },
    {
      flag: "--expect-order",
      value: "worker:completed,reviewer:",
      format: "<a>:<status>,<b>:<status>",
    },
    {
      flag: "--expect-order",
      value: "worker:completed,",
      format: "<a>:<status>,<b>:<status>",
    },
    { flag: "--expect-order", value: true, format: "<a>:<status>,<b>:<status>" },
  ];
  for (const entry of cases) {
    assert.throws(
      () => parseSubagentExpectation(entry.flag, entry.value),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        const shown = typeof entry.value === "string" ? entry.value : "true";
        assert.ok(error.message.includes(shown), error.message);
        assert.ok(error.message.includes(entry.format), error.message);
        return true;
      },
      `${entry.flag} ${String(entry.value)}`,
    );
  }
});

function sampleSubagent(
  id: string,
  agent: string,
  index: number,
  steps: Array<[status: string, seq: number]>,
): SubagentRecord {
  const lifecycle = steps.map(([status, seq]) => ({
    status,
    at: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
    seq,
  }));
  return {
    id,
    agent,
    index,
    parentToolCallId: "call-task-1",
    detached: false,
    sessionFile: null,
    status: steps[steps.length - 1]?.[0] ?? "",
    lifecycle,
  };
}

function workerAndReviewer(): SubagentRecord[] {
  return [
    sampleSubagent("worker-1", "worker", 0, [
      ["spawned", 1],
      ["started", 2],
      ["completed", 8],
    ]),
    sampleSubagent("reviewer-1", "reviewer", 1, [
      ["spawned", 1],
      ["started", 3],
      ["aborted", 9],
    ]),
  ];
}

test("Story 5: checkSubagentExpectations checks status by id then agent and names lifecycles", () => {
  const subagents = workerAndReviewer();
  const results = checkSubagentExpectations(subagents, [
    { kind: "status", target: "worker", status: "completed" },
    { kind: "status", target: "reviewer-1", status: "completed" },
    { kind: "status", target: "ghost", status: "completed" },
  ]);
  assert.deepEqual(results.map((entry) => entry.name), [
    "subagents: worker=completed",
    "subagents: reviewer-1=completed",
    "subagents: ghost=completed",
  ]);
  assert.equal(results[0]?.passed, true);
  assert.ok(
    results[0]?.detail.includes(
      "worker-1(worker): spawned@1 → started@2 → completed@8",
    ),
    results[0]?.detail,
  );
  assert.equal(results[1]?.passed, false);
  assert.ok(
    results[1]?.detail.includes(
      "reviewer-1(reviewer): spawned@1 → started@3 → aborted@9",
    ),
    results[1]?.detail,
  );
  assert.equal(results[2]?.passed, false);
  assert.ok(
    results[2]?.detail.includes('no subagent matches "ghost"'),
    results[2]?.detail,
  );

  const precedence = [
    sampleSubagent("worker", "other", 0, [["started", 1]]),
    sampleSubagent("other-1", "worker", 1, [["started", 1], ["aborted", 2]]),
  ];
  const byId = checkSubagentExpectations(precedence, [
    { kind: "status", target: "worker", status: "aborted" },
  ]);
  assert.equal(byId[0]?.passed, false);
  assert.ok(byId[0]?.detail.includes("worker(other)"), byId[0]?.detail);
  assert.equal(byId[0]?.detail.includes("other-1(worker)"), false);
});

test("Story 5: checkSubagentExpectations checks first matching entries in strictly increasing seq order", () => {
  const subagents = workerAndReviewer();
  const results = checkSubagentExpectations(subagents, [
    { kind: "order", steps: [{ target: "worker", status: "completed" }, { target: "reviewer", status: "started" }] },
    { kind: "order", steps: [{ target: "worker", status: "started" }, { target: "reviewer", status: "started" }] },
    { kind: "order", steps: [{ target: "worker", status: "spawned" }, { target: "reviewer", status: "spawned" }] },
    { kind: "order", steps: [{ target: "worker", status: "completed" }, { target: "ghost", status: "started" }] },
    { kind: "order", steps: [{ target: "worker", status: "completed" }, { target: "reviewer", status: "completed" }] },
  ]);
  assert.deepEqual(results.map((entry) => entry.name), [
    "subagents: order worker:completed,reviewer:started",
    "subagents: order worker:started,reviewer:started",
    "subagents: order worker:spawned,reviewer:spawned",
    "subagents: order worker:completed,ghost:started",
    "subagents: order worker:completed,reviewer:completed",
  ]);
  assert.equal(results[0]?.passed, false);
  assert.ok(
    results[0]?.detail.includes(
      "worker-1(worker): spawned@1 → started@2 → completed@8",
    ),
    results[0]?.detail,
  );
  assert.ok(
    results[0]?.detail.includes(
      "reviewer-1(reviewer): spawned@1 → started@3 → aborted@9",
    ),
    results[0]?.detail,
  );
  assert.equal(results[1]?.passed, true);
  assert.equal(results[2]?.passed, false);
  assert.equal(results[3]?.passed, false);
  assert.ok(
    results[3]?.detail.includes('no subagent matches "ghost"'),
    results[3]?.detail,
  );
  assert.equal(results[4]?.passed, false);
  assert.ok(
    results[4]?.detail.includes("reviewer-1(reviewer)"),
    results[4]?.detail,
  );
});

test("Story 5: checkSubagentExpectations checks none_running from each subagent's last status", () => {
  const subagents = workerAndReviewer();
  const passed = checkSubagentExpectations(subagents, [{ kind: "none_running" }]);
  assert.deepEqual(passed, [
    {
      name: "subagents: none running",
      passed: true,
      detail: "no subagent is running",
    },
  ]);

  const running = [
    sampleSubagent("worker-1", "worker", 0, [
      ["spawned", 1],
      ["started", 2],
    ]),
    sampleSubagent("reviewer-1", "reviewer", 1, [
      ["spawned", 1],
      ["started", 2],
      ["waiting", 3],
    ]),
  ];
  const failed = checkSubagentExpectations(running, [{ kind: "none_running" }]);
  assert.equal(failed[0]?.passed, false);
  assert.ok(
    failed[0]?.detail.includes(
      "worker-1(worker): spawned@1 → started@2",
    ),
    failed[0]?.detail,
  );
  assert.equal(failed[0]?.detail.includes("reviewer-1"), false);
});

test("Story 8: on a truncated log none-running fails and every failed detail names the cut", () => {
  const truncated = { seq: 9, maxLogBytes: 100 };
  const note = "; evidence log truncated at seq 9";
  const done = sampleSubagent("worker-1", "worker", 0, [
    ["spawned", 1],
    ["completed", 2],
  ]);
  const running = sampleSubagent("reviewer-1", "reviewer", 1, [
    ["spawned", 1],
    ["started", 3],
  ]);

  const clean = checkSubagentExpectations([done], [{ kind: "none_running" }], truncated);
  assert.equal(clean[0]?.passed, false);
  assert.equal(clean[0]?.detail, `no stored subagent is running${note}`);

  const results = checkSubagentExpectations(
    [done, running],
    [
      { kind: "none_running" },
      { kind: "status", target: "ghost", status: "started" },
      {
        kind: "order",
        steps: [
          { target: "reviewer", status: "started" },
          { target: "worker", status: "completed" },
        ],
      },
      { kind: "status", target: "worker", status: "completed" },
    ],
    truncated,
  );
  assert.deepEqual(
    results.map((result) => result.passed),
    [false, false, false, true],
  );
  assert.equal(results[0]?.detail, `reviewer-1(reviewer): spawned@1 → started@3${note}`);
  assert.equal(results[1]?.detail, `no stored subagent matches "ghost"${note}`);
  assert.ok(results[2]?.detail.endsWith(note), results[2]?.detail);
  assert.equal(results[3]?.detail, "worker-1(worker): spawned@1 → completed@2");
});
