import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkToolExpectations,
  collectToolCalls,
  type ToolCall,
} from "../../src/core/tool-calls.ts";
import type { OmpEvent } from "../../src/core/omp-summary.ts";

function rpcOut(
  seq: number,
  at: string,
  frame: Record<string, unknown>,
): OmpEvent {
  return { type: "rpc_out", at, seq, frame };
}

function promptIn(seq: number, at: string, id: string): OmpEvent {
  return { type: "rpc_in", at, seq, command: { type: "prompt", id } };
}

test("Story 4: an end frame without a start is listed with input null", () => {
  const events: OmpEvent[] = [
    promptIn(1, "2026-01-01T00:00:00.000Z", "prompt-a"),
    rpcOut(2, "2026-01-01T00:00:01.000Z", {
      type: "tool_execution_end",
      toolCallId: "call-end-only",
      toolName: "bash",
      result: { content: [{ type: "text", text: "boom" }], details: { code: 1 } },
      isError: true,
    }),
  ];
  assert.deepEqual(collectToolCalls(events), [
    {
      toolCallId: "call-end-only",
      name: "bash",
      input: null,
      result: { content: [{ type: "text", text: "boom" }], details: { code: 1 } },
      isError: true,
      startedAt: null,
      endedAt: "2026-01-01T00:00:01.000Z",
      seq: 2,
      promptId: "prompt-a",
      subagentId: null,
      complete: true,
    },
  ]);
});

test("Story 4: a start frame without an end is listed incomplete with null result and error flag", () => {
  const events: OmpEvent[] = [
    promptIn(1, "2026-01-01T00:00:00.000Z", "prompt-a"),
    rpcOut(2, "2026-01-01T00:00:01.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-running",
      toolName: "read",
      args: { path: "src/main.ts" },
    }),
  ];
  assert.deepEqual(collectToolCalls(events), [
    {
      toolCallId: "call-running",
      name: "read",
      input: { path: "src/main.ts" },
      result: null,
      isError: null,
      startedAt: "2026-01-01T00:00:01.000Z",
      endedAt: null,
      seq: 2,
      promptId: "prompt-a",
      subagentId: null,
      complete: false,
    },
  ]);
});

test("Story 4: subagent_event frames inside rpc_out pair by subagentId and toolCallId", () => {
  const events: OmpEvent[] = [
    promptIn(1, "2026-01-01T00:00:00.000Z", "prompt-a"),
    rpcOut(2, "2026-01-01T00:00:02.000Z", {
      type: "tool_execution_start",
      toolCallId: "shared",
      toolName: "read",
      args: { path: "README.md" },
    }),
    rpcOut(3, "2026-01-01T00:00:03.000Z", {
      type: "tool_execution_end",
      toolCallId: "shared",
      toolName: "read",
      result: { content: [], details: {} },
      isError: false,
    }),
    rpcOut(4, "2026-01-01T00:00:04.000Z", {
      type: "subagent_event",
      payload: {
        id: "worker",
        event: {
          type: "tool_execution_start",
          toolCallId: "shared",
          toolName: "bash",
          args: { command: "ls" },
        },
      },
    }),
    rpcOut(5, "2026-01-01T00:00:05.000Z", {
      type: "subagent_event",
      payload: {
        id: "worker",
        event: {
          type: "tool_execution_end",
          toolCallId: "shared",
          toolName: "bash",
          result: { content: [{ type: "text", text: "out" }], details: {} },
          isError: false,
        },
      },
    }),
  ];
  const calls = collectToolCalls(events);
  assert.deepEqual(
    calls.map((call) => ({
      toolCallId: call.toolCallId,
      name: call.name,
      subagentId: call.subagentId,
      promptId: call.promptId,
      complete: call.complete,
    })),
    [
      {
        toolCallId: "shared",
        name: "read",
        subagentId: null,
        promptId: "prompt-a",
        complete: true,
      },
      {
        toolCallId: "shared",
        name: "bash",
        subagentId: "worker",
        promptId: "prompt-a",
        complete: true,
      },
    ],
  );
  assert.deepEqual(calls[1]?.input, { command: "ls" });
});

test("Story 4: calls are ordered by their start frame's seq", () => {
  const events: OmpEvent[] = [
    rpcOut(5, "2026-01-01T00:00:05.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-bash",
      toolName: "bash",
      args: { command: "ls" },
    }),
    promptIn(1, "2026-01-01T00:00:00.000Z", "prompt-a"),
    rpcOut(2, "2026-01-01T00:00:02.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-read",
      toolName: "read",
      args: { path: "README.md" },
    }),
    rpcOut(6, "2026-01-01T00:00:06.000Z", {
      type: "tool_execution_end",
      toolCallId: "call-bash",
      toolName: "bash",
      result: { content: [], details: {} },
      isError: false,
    }),
    rpcOut(3, "2026-01-01T00:00:03.000Z", {
      type: "tool_execution_end",
      toolCallId: "call-read",
      toolName: "read",
      result: { content: [], details: {} },
      isError: false,
    }),
  ];
  const calls = collectToolCalls(events);
  assert.deepEqual(
    calls.map((call) => ({ name: call.name, seq: call.seq, promptId: call.promptId })),
    [
      { name: "read", seq: 2, promptId: "prompt-a" },
      { name: "bash", seq: 5, promptId: "prompt-a" },
    ],
  );
  assert.equal(calls[0]?.complete, true);
  assert.equal(calls[1]?.complete, true);
});

const capturedToolCommandsEndFrame: Record<string, unknown> = {
  type: "tool_execution_end",
  toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696",
  toolName: "bash",
  result: {
    content: [{ type: "text", text: "HELLO\n" }],
    details: {
      wallTimeNoticeEmitted: false,
      timeoutSeconds: 30,
      wallTimeMs: 43.74705999999969,
      toolCommands: [
        {
          tool: "shout",
          mode: "execute",
          exitCode: 0,
          args: { text: "hello" },
          tier: "exec",
        },
      ],
      trace: { v: 1, seq: 7, status: 0, script: "shout hello" },
    },
  },
  isError: false,
};

test("D94: a completed bash call emits its execute tool-command dispatches right after it", () => {
  const events: OmpEvent[] = [
    promptIn(1, "2026-12-20T21:35:43.000Z", "prompt-a"),
    rpcOut(189, "2026-12-20T21:35:43.507Z", capturedToolCommandsEndFrame),
  ];
  const bashCall = {
    toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696",
    name: "bash",
    input: null,
    result: capturedToolCommandsEndFrame.result,
    isError: false,
    startedAt: null,
    endedAt: "2026-12-20T21:35:43.507Z",
    seq: 189,
    promptId: "prompt-a",
    subagentId: null,
    complete: true,
  };
  assert.deepEqual(collectToolCalls(events), [
    bashCall,
    {
      toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696#0",
      name: "shout",
      input: { text: "hello" },
      result: null,
      isError: false,
      startedAt: null,
      endedAt: "2026-12-20T21:35:43.507Z",
      seq: 189,
      promptId: "prompt-a",
      subagentId: null,
      complete: true,
      via: "bash",
    },
  ]);
});

test("D94: tool-command exit codes, modes, indexes, updates and subagents follow the frame rule", () => {
  const events: OmpEvent[] = [
    promptIn(1, "2026-01-01T00:00:00.000Z", "prompt-a"),
    rpcOut(2, "2026-01-01T00:00:02.000Z", {
      type: "tool_execution_start",
      toolCallId: "call-bash",
      toolName: "bash",
      args: { command: "shout hi && shout fail" },
    }),
    rpcOut(3, "2026-01-01T00:00:03.000Z", {
      type: "tool_execution_update",
      toolCallId: "call-bash",
      toolName: "bash",
      result: {
        content: [],
        details: {
          toolCommands: [
            { tool: "partial", mode: "execute", exitCode: 0, args: {} },
          ],
        },
      },
    }),
    rpcOut(4, "2026-01-01T00:00:04.000Z", {
      type: "tool_execution_end",
      toolCallId: "call-bash",
      toolName: "bash",
      result: {
        content: [],
        details: {
          toolCommands: [
            { tool: "shout", mode: "help", exitCode: 0, args: { text: "x" } },
            { tool: "shout", mode: "execute", exitCode: 0, args: { text: "hi" } },
            { tool: "shout", mode: "execute", exitCode: 2, args: { text: "fail" } },
            { tool: "shout", mode: "execute", args: { text: "no-code" } },
            null,
            { tool: 7, mode: "execute" },
          ],
        },
      },
      isError: true,
    }),
    rpcOut(5, "2026-01-01T00:00:05.000Z", {
      type: "subagent_event",
      payload: {
        id: "worker",
        event: {
          type: "tool_execution_start",
          toolCallId: "call-sub-bash",
          toolName: "bash",
          args: { command: "shout sub" },
        },
      },
    }),
    rpcOut(6, "2026-01-01T00:00:06.000Z", {
      type: "subagent_event",
      payload: {
        id: "worker",
        event: {
          type: "tool_execution_end",
          toolCallId: "call-sub-bash",
          toolName: "bash",
          result: {
            content: [],
            details: {
              toolCommands: [
                { tool: "shout", mode: "execute", exitCode: 0, args: { text: "sub" } },
              ],
            },
          },
          isError: false,
        },
      },
    }),
  ];
  const calls = collectToolCalls(events);
  assert.deepEqual(
    calls.map((call) => ({
      toolCallId: call.toolCallId,
      name: call.name,
      input: call.input,
      isError: call.isError,
      seq: call.seq,
      promptId: call.promptId,
      subagentId: call.subagentId,
      complete: call.complete,
      via: call.via,
    })),
    [
      {
        toolCallId: "call-bash",
        name: "bash",
        input: { command: "shout hi && shout fail" },
        isError: true,
        seq: 2,
        promptId: "prompt-a",
        subagentId: null,
        complete: true,
        via: undefined,
      },
      {
        toolCallId: "call-bash#1",
        name: "shout",
        input: { text: "hi" },
        isError: false,
        seq: 2,
        promptId: "prompt-a",
        subagentId: null,
        complete: true,
        via: "bash",
      },
      {
        toolCallId: "call-bash#2",
        name: "shout",
        input: { text: "fail" },
        isError: true,
        seq: 2,
        promptId: "prompt-a",
        subagentId: null,
        complete: true,
        via: "bash",
      },
      {
        toolCallId: "call-bash#3",
        name: "shout",
        input: { text: "no-code" },
        isError: true,
        seq: 2,
        promptId: "prompt-a",
        subagentId: null,
        complete: true,
        via: "bash",
      },
      {
        toolCallId: "call-sub-bash",
        name: "bash",
        input: { command: "shout sub" },
        isError: false,
        seq: 5,
        promptId: "prompt-a",
        subagentId: "worker",
        complete: true,
        via: undefined,
      },
      {
        toolCallId: "call-sub-bash#0",
        name: "shout",
        input: { text: "sub" },
        isError: false,
        seq: 5,
        promptId: "prompt-a",
        subagentId: "worker",
        complete: true,
        via: "bash",
      },
    ],
  );
  assert.equal(Object.hasOwn(calls[0] as object, "via"), false);
  assert.equal(Object.hasOwn(calls[1] as object, "via"), true);
});

function makeCall(overrides: Partial<ToolCall> & { toolCallId: string; name: string }): ToolCall {
  return {
    input: null,
    result: null,
    isError: null,
    startedAt: null,
    endedAt: null,
    seq: 1,
    promptId: null,
    subagentId: null,
    complete: true,
    ...overrides,
  };
}

test("Story 4: checkToolExpectations matches names, argument subsets with deep equality, and no-error", () => {
  const calls: ToolCall[] = [
    makeCall({
      toolCallId: "call-bash",
      name: "bash",
      input: { command: "ls", cwd: "/tmp", options: { all: true } },
      isError: false,
    }),
    makeCall({
      toolCallId: "call-read",
      name: "read",
      input: { path: "README.md" },
      isError: true,
    }),
    makeCall({
      toolCallId: "call-write",
      name: "write",
      input: null,
      isError: true,
    }),
  ];
  const results = checkToolExpectations(calls, [
    { kind: "called", name: "bash" },
    {
      kind: "called",
      name: "bash",
      args: { command: "ls", options: { all: true } },
    },
    { kind: "called", name: "read", args: { path: "README.md" } },
    { kind: "called", name: "write" },
    { kind: "called", name: "bash", args: { command: "pwd" } },
    { kind: "called", name: "missing" },
    { kind: "no_error" },
  ]);
  assert.deepEqual(
    results.map((result) => ({ name: result.name, passed: result.passed })),
    [
      { name: "tools: called bash", passed: true },
      {
        name: 'tools: called bash with {"command":"ls","options":{"all":true}}',
        passed: true,
      },
      { name: 'tools: called read with {"path":"README.md"}', passed: true },
      { name: "tools: called write", passed: true },
      { name: 'tools: called bash with {"command":"pwd"}', passed: false },
      { name: "tools: called missing", passed: false },
      { name: "tools: no error", passed: false },
    ],
  );
  const argFail = results[4];
  assert.ok(argFail !== undefined);
  assert.ok(argFail.detail.includes("call-bash"), argFail.detail);
  assert.ok(argFail.detail.includes('"command":"ls"'), argFail.detail);
  assert.ok(!argFail.detail.includes("call-read"), argFail.detail);
  const missingFail = results[5];
  assert.ok(missingFail !== undefined);
  assert.equal(missingFail.detail, "no call named missing");
  const noErrorFail = results[6];
  assert.ok(noErrorFail !== undefined);
  assert.ok(noErrorFail.detail.includes("call-read"), noErrorFail.detail);
  assert.ok(noErrorFail.detail.includes("call-write"), noErrorFail.detail);
  assert.ok(!noErrorFail.detail.includes("call-bash"), noErrorFail.detail);
  for (const result of results) {
    assert.equal(typeof result.detail, "string");
    assert.ok(result.detail.length > 0);
  }
});

test("Story 4: checkToolExpectations no-error passes when no call has isError true", () => {
  const calls: ToolCall[] = [
    makeCall({ toolCallId: "call-1", name: "bash", input: { command: "ls" }, isError: false }),
    makeCall({ toolCallId: "call-2", name: "read", input: { path: "a" }, isError: null }),
  ];
  assert.deepEqual(
    checkToolExpectations(calls, [{ kind: "no_error" }]).map((result) => ({
      name: result.name,
      passed: result.passed,
    })),
    [{ name: "tools: no error", passed: true }],
  );
});

test("Story 4: a called args expectation rejects a call whose input is not an object", () => {
  const calls: ToolCall[] = [
    makeCall({ toolCallId: "call-null", name: "bash", input: null, isError: false }),
  ];
  const results = checkToolExpectations(calls, [
    { kind: "called", name: "bash", args: {} },
  ]);
  assert.equal(results[0]?.passed, false);
});

test("Story 7: on a truncated log no-error fails and every failed detail names the cut", () => {
  const truncated = { seq: 9, maxLogBytes: 100 };
  const note = "; evidence log truncated at seq 9";
  const ok = makeCall({ toolCallId: "call-ok", name: "read", input: { path: "a" }, isError: false });
  const bad = makeCall({ toolCallId: "call-bad", name: "bash", input: {}, isError: true });

  const clean = checkToolExpectations([ok], [{ kind: "no_error" }], truncated);
  assert.equal(clean[0]?.passed, false);
  assert.equal(clean[0]?.detail, `no stored call has isError true${note}`);

  const results = checkToolExpectations(
    [ok, bad],
    [
      { kind: "no_error" },
      { kind: "called", name: "missing" },
      { kind: "called", name: "read", args: { path: "b" } },
      { kind: "called", name: "missing", args: {} },
      { kind: "called", name: "read", args: { path: "a" } },
    ],
    truncated,
  );
  assert.deepEqual(
    results.map((result) => result.passed),
    [false, false, false, false, true],
  );
  assert.equal(results[0]?.detail, `calls with isError true: call-bad${note}`);
  assert.equal(results[1]?.detail, `no stored call named missing${note}`);
  assert.ok(results[2]?.detail.startsWith("no stored call named read matched "), results[2]?.detail);
  assert.ok(results[2]?.detail.endsWith(note), results[2]?.detail);
  assert.equal(results[3]?.detail, `no stored call named missing${note}`);
  assert.equal(results[4]?.detail, "matched call call-ok");
});
