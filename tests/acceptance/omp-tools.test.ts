import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
} from "../helpers.ts";

const TOOLS_SCENARIO = fileURLToPath(
  new URL("../fakes/scenarios/tools.json", import.meta.url),
);

const CallKeys = [
  "complete",
  "endedAt",
  "input",
  "isError",
  "name",
  "promptId",
  "result",
  "seq",
  "startedAt",
  "subagentId",
  "toolCallId",
];

function readSummary(run: { home: string; runId: string }): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      join(run.home, "runs", run.runId, "evidence", "summary.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
}

function errorCallScenario(): Record<string, unknown> {
  return {
    version: "19.4.0",
    ready: {},
    responses: {
      negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
      set_subagent_subscription: { success: true, data: null },
      get_available_models: {
        success: true,
        data: {
          models: [
            {
              provider: "anthropic",
              id: "claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              reasoning: true,
            },
          ],
        },
      },
      set_model: { success: true, data: {} },
      prompt: { success: true, data: null },
    },
    onPrompt: [
      [
        {
          frame: {
            type: "tool_execution_start",
            toolCallId: "call_err_1",
            toolName: "bash",
            args: { command: "false" },
          },
        },
        {
          frame: {
            type: "tool_execution_end",
            toolCallId: "call_err_1",
            toolName: "bash",
            result: {
              content: [{ type: "text", text: "failed" }],
              details: { exitCode: 1 },
            },
            isError: true,
          },
        },
        {
          frame: {
            type: "agent_end",
            isTerminal: true,
            messages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "failed" }],
              },
            ],
          },
        },
        {
          frame: {
            type: "prompt_result",
            id: "{{id}}",
            agentInvoked: true,
            status: "completed",
            sessionSettled: false,
          },
        },
        { delayMs: 20 },
        { frame: { type: "session_settled" } },
      ],
    ],
    onStdinClose: { exitCode: 0 },
  };
}

function bashToolCommandsScenario(toolCommands: unknown[]): Record<string, unknown> {
  return {
    version: "19.4.0",
    ready: {},
    responses: {
      negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
      set_subagent_subscription: { success: true, data: null },
      get_available_models: {
        success: true,
        data: {
          models: [
            {
              provider: "anthropic",
              id: "claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              reasoning: true,
            },
          ],
        },
      },
      set_model: { success: true, data: {} },
      prompt: { success: true, data: null },
    },
    onPrompt: [
      [
        {
          frame: {
            type: "tool_execution_start",
            toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696",
            toolName: "bash",
            args: { command: "shout hello" },
          },
        },
        {
          frame: {
            type: "tool_execution_end",
            toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696",
            toolName: "bash",
            result: {
              content: [{ type: "text", text: "HELLO\n" }],
              details: {
                wallTimeNoticeEmitted: false,
                timeoutSeconds: 30,
                wallTimeMs: 43.74705999999969,
                toolCommands,
                trace: { v: 1, seq: 7, status: 0, script: "shout hello" },
              },
            },
            isError: false,
          },
        },
        {
          frame: {
            type: "agent_end",
            isTerminal: true,
            messages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "HELLO" }],
              },
            ],
          },
        },
        {
          frame: {
            type: "prompt_result",
            id: "{{id}}",
            agentInvoked: true,
            status: "completed",
            sessionSettled: false,
          },
        },
        { delayMs: 20 },
        { frame: { type: "session_settled" } },
      ],
    ],
    onStdinClose: { exitCode: 0 },
  };
}

async function launchToolsRun(
  scenario: string | Record<string, unknown> = TOOLS_SCENARIO,
): Promise<{ home: string; cwd: string; env: NodeJS.ProcessEnv; runId: string; promptId: string }> {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env, scenario });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const runId = (launch.body.data as Record<string, unknown>).runId as string;
  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "list files"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const promptId = (parseJsonObject(prompt.stdout).data as Record<string, unknown>)
    .promptId as string;
  assert.equal(typeof promptId, "string");
  return { home: testEnv.home, cwd, env: testEnv.env, runId, promptId };
}

test("Story 4: omp tools returns the read and bash calls in order with input, result and prompt id", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TOOLS_SCENARIO,
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const runId = (launch.body.data as Record<string, unknown>).runId as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "list files"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const promptData = parseJsonObject(prompt.stdout).data as Record<string, unknown>;
  const promptId = promptData.promptId as string;
  assert.equal(typeof promptId, "string");

  const result = await spawnCli(["omp", "tools", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp tools");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.runId, runId);
  const calls = data.calls as Array<Record<string, unknown>>;
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["read", "bash"],
  );
  for (const call of calls) {
    assert.deepEqual(Object.keys(call).sort(), CallKeys);
    assert.equal(typeof call.startedAt, "string");
    assert.equal(typeof call.endedAt, "string");
    assert.equal(typeof call.seq, "number");
    assert.equal(typeof call.promptId, "string");
    assert.equal(call.subagentId, null);
    assert.equal(call.complete, true);
    assert.equal(call.isError, false);
    assert.equal(call.promptId, promptId);
  }
  const [readCall, bashCall] = calls;
  assert.equal(readCall?.toolCallId, "call_read_1");
  assert.deepEqual(readCall?.input, { path: "README.md" });
  assert.deepEqual(readCall?.result, {
    content: [{ type: "text", text: "# README" }],
    details: {},
  });
  assert.equal(bashCall?.toolCallId, "call_bash_1");
  assert.deepEqual(bashCall?.input, { command: "ls" });
  assert.deepEqual(bashCall?.result, {
    content: [{ type: "text", text: "README.md" }],
    details: {},
  });
  assert.ok(
    (readCall?.seq as number) < (bashCall?.seq as number),
    "calls must be ordered by their start sequence",
  );
});

test("Story 4: subagent calls are omitted by default and selectable with --all or --subagent", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));

  const defaultResult = await spawnCli(
    ["omp", "tools", "--run", run.runId],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(defaultResult.code, 0, defaultResult.stdout + defaultResult.stderr);
  const defaultCalls = (
    parseJsonObject(defaultResult.stdout).data as Record<string, unknown>
  ).calls as Array<Record<string, unknown>>;
  assert.deepEqual(
    defaultCalls.map((call) => call.name),
    ["read", "bash"],
  );
  assert.ok(defaultCalls.every((call) => call.subagentId === null));

  const allResult = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--all"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(allResult.code, 0, allResult.stdout + allResult.stderr);
  const allCalls = (
    parseJsonObject(allResult.stdout).data as Record<string, unknown>
  ).calls as Array<Record<string, unknown>>;
  assert.deepEqual(
    allCalls.map((call) => call.name),
    ["read", "bash", "bash"],
  );
  const workerCall = allCalls[2];
  assert.equal(workerCall?.toolCallId, "call_sub_1");
  assert.equal(workerCall?.subagentId, "worker");
  assert.deepEqual(workerCall?.input, { command: "echo sub" });
  assert.equal(workerCall?.complete, true);
  assert.equal(workerCall?.isError, false);
  assert.equal(workerCall?.promptId, run.promptId);

  const subResult = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--subagent", "worker"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(subResult.code, 0, subResult.stdout + subResult.stderr);
  const subCalls = (
    parseJsonObject(subResult.stdout).data as Record<string, unknown>
  ).calls as Array<Record<string, unknown>>;
  assert.equal(subCalls.length, 1);
  assert.equal(subCalls[0]?.toolCallId, "call_sub_1");
  assert.equal(subCalls[0]?.subagentId, "worker");

  const conflict = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--subagent", "worker", "--all"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(conflict.code, 2, conflict.stdout + conflict.stderr);
  const conflictBody = parseJsonObject(conflict.stdout);
  assert.equal(conflictBody.ok, false);
  assert.equal(conflictBody.command, "omp tools");
  const conflictError = conflictBody.error as Record<string, unknown>;
  assert.equal(conflictError.code, "usage");
  assert.equal(conflictError.fix, "omp-verify omp tools --help");
});

test("Story 4: --prompt keeps matching calls and an unknown prompt id exits 2 usage naming ids present", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));

  const filtered = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--prompt", run.promptId],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(filtered.code, 0, filtered.stdout + filtered.stderr);
  const filteredCalls = (
    parseJsonObject(filtered.stdout).data as Record<string, unknown>
  ).calls as Array<Record<string, unknown>>;
  assert.deepEqual(
    filteredCalls.map((call) => call.name),
    ["read", "bash"],
  );
  assert.ok(filteredCalls.every((call) => call.promptId === run.promptId));

  const unknown = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--prompt", "prompt_missing"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr);
  const unknownBody = parseJsonObject(unknown.stdout);
  assert.equal(unknownBody.ok, false);
  assert.equal(unknownBody.command, "omp tools");
  const unknownError = unknownBody.error as Record<string, unknown>;
  assert.equal(unknownError.code, "usage");
  const message = unknownError.message as string;
  assert.ok(message.includes("prompt_missing"), message);
  assert.ok(message.includes(run.promptId), message);
  assert.equal(unknownError.fix, `omp-verify omp tools --run ${run.runId}`);
});

test("Story 11: omp tools after omp stop returns the same calls", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));

  const before = await spawnCli(["omp", "tools", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(before.code, 0, before.stdout + before.stderr);
  const beforeCalls = (
    parseJsonObject(before.stdout).data as Record<string, unknown>
  ).calls;

  const stop = await spawnCli(["omp", "stop", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const after = await spawnCli(["omp", "tools", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(after.code, 0, after.stdout + after.stderr);
  const afterBody = parseJsonObject(after.stdout);
  assert.equal(afterBody.ok, true);
  const afterCalls = (afterBody.data as Record<string, unknown>).calls;
  assert.deepEqual(afterCalls, beforeCalls);
  assert.equal((afterCalls as unknown[]).length, 2);
});

test("Story 4: omp tools on a cli run exits 2 usage naming the kind", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const created = await spawnCli(["cli", "run", "--", "sh", "-c", "echo hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const cliRunId = (parseJsonObject(created.stdout).data as Record<string, unknown>)
    .runId as string;

  const result = await spawnCli(["omp", "tools", "--run", cliRunId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp tools");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "usage");
  assert.ok((error.message as string).includes('"cli"'), error.message as string);
});

test("Story 4: passing expectations return assertions and record them in summary.json", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "bash",
      "--expect-args",
      '{"command":"ls"}',
      "--expect-called",
      "read",
      "--expect-no-error",
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp tools");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.runId, run.runId);
  assert.equal((data.calls as unknown[]).length, 2);
  assert.deepEqual(data.assertions, [
    { name: 'tools: called bash with {"command":"ls"}', passed: true },
    { name: "tools: called read", passed: true },
    { name: "tools: no error", passed: true },
  ]);
  const summary = readSummary(run);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    assertions.map((entry) => ({ name: entry.name, passed: entry.passed })),
    [
      { name: 'tools: called bash with {"command":"ls"}', passed: true },
      { name: "tools: called read", passed: true },
      { name: "tools: no error", passed: true },
    ],
  );
  assert.ok(assertions.every((entry) => typeof entry.detail === "string"));
});

test("Story 4: a failed expectation exits 1 check_failed with data in error.context and summary passed false", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--expect-called", "write"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp tools");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.fix, `omp-verify evidence --run ${run.runId}`);
  const message = error.message as string;
  assert.ok(message.includes("tools: called write"), message);
  assert.ok(message.includes("no call named write"), message);
  const context = error.context as Record<string, unknown>;
  assert.deepEqual(Object.keys(context).sort(), ["assertions", "calls", "runId"]);
  assert.equal(context.runId, run.runId);
  const contextCalls = context.calls as Array<Record<string, unknown>>;
  assert.deepEqual(
    contextCalls.map((call) => call.name),
    ["read", "bash"],
  );
  assert.deepEqual(context.assertions, [
    { name: "tools: called write", passed: false },
  ]);
  const summary = readSummary(run);
  assert.equal(summary.passed, false);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.equal(assertions.length, 1);
  assert.equal(assertions[0]?.name, "tools: called write");
  assert.equal(assertions[0]?.passed, false);
  assert.equal(assertions[0]?.detail, "no call named write");
});

test("Story 4: a failed --expect-args names the calls seen with that name", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "bash",
      "--expect-args",
      '{"command":"pwd"}',
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.fix, `omp-verify evidence --run ${run.runId}`);
  const message = error.message as string;
  assert.ok(
    message.includes('tools: called bash with {"command":"pwd"}'),
    message,
  );
  assert.ok(message.includes("call_bash_1"), message);
  assert.ok(message.includes('"command":"ls"'), message);
  const context = error.context as Record<string, unknown>;
  assert.deepEqual(context.assertions, [
    { name: 'tools: called bash with {"command":"pwd"}', passed: false },
  ]);
});

test("Story 4: a call with isError true fails --expect-no-error naming the call id", async (t) => {
  const run = await launchToolsRun(errorCallScenario());
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--expect-no-error"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const message = error.message as string;
  assert.ok(message.includes("tools: no error"), message);
  assert.ok(message.includes("call_err_1"), message);
  const context = error.context as Record<string, unknown>;
  assert.deepEqual(context.assertions, [
    { name: "tools: no error", passed: false },
  ]);
});

test("D94: a bash tool-command dispatch counts as a tool call for expectations", async (t) => {
  const run = await launchToolsRun(
    bashToolCommandsScenario([
      {
        tool: "shout",
        mode: "execute",
        exitCode: 0,
        args: { text: "hello" },
        tier: "exec",
      },
    ]),
  );
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "shout",
      "--expect-args",
      '{"text":"hello"}',
      "--expect-no-error",
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(data.assertions, [
    { name: 'tools: called shout with {"text":"hello"}', passed: true },
    { name: "tools: no error", passed: true },
  ]);
  const calls = data.calls as Array<Record<string, unknown>>;
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["bash", "shout"],
  );
  const [bashCall, shoutCall] = calls;
  assert.equal(bashCall?.toolCallId, "call_00_AXtEuJzbAgMKxHXaCfOa8696");
  assert.equal(Object.hasOwn(bashCall as object, "via"), false);
  assert.deepEqual(shoutCall, {
    toolCallId: "call_00_AXtEuJzbAgMKxHXaCfOa8696#0",
    name: "shout",
    input: { text: "hello" },
    result: null,
    isError: false,
    startedAt: bashCall?.startedAt,
    endedAt: bashCall?.endedAt,
    seq: bashCall?.seq,
    promptId: bashCall?.promptId,
    subagentId: null,
    complete: true,
    via: "bash",
  });
  assert.equal(shoutCall?.promptId, run.promptId);
});

test("D94: a bash tool-command entry with non-zero exitCode fails --expect-no-error", async (t) => {
  const run = await launchToolsRun(
    bashToolCommandsScenario([
      { tool: "shout", mode: "execute", exitCode: 1, args: { text: "a" }, tier: "exec" },
      { tool: "shout", mode: "execute", exitCode: 2, args: { text: "b" }, tier: "exec" },
    ]),
  );
  t.after(() => killRecorded(run.home));
  const result = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "shout",
      "--expect-no-error",
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const message = error.message as string;
  assert.ok(message.includes("tools: no error"), message);
  assert.ok(message.includes("call_00_AXtEuJzbAgMKxHXaCfOa8696#0"), message);
  assert.ok(message.includes("call_00_AXtEuJzbAgMKxHXaCfOa8696#1"), message);
});

test("D94: a bash tool-command entry with mode help is not a tool call", async (t) => {
  const run = await launchToolsRun(
    bashToolCommandsScenario([
      { tool: "shout", mode: "help", exitCode: 0, args: { text: "hello" }, tier: "exec" },
    ]),
  );
  t.after(() => killRecorded(run.home));
  const listed = await spawnCli(["omp", "tools", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(listed.code, 0, listed.stdout + listed.stderr);
  const listedCalls = (
    parseJsonObject(listed.stdout).data as Record<string, unknown>
  ).calls as Array<Record<string, unknown>>;
  assert.deepEqual(
    listedCalls.map((call) => call.name),
    ["bash"],
  );
  const result = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--expect-called", "shout"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("no call named shout"), error.message as string);
});

test("Story 11/4: expectations after omp stop record through the summary rebuild fallback", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const stop = await spawnCli(["omp", "stop", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const pass = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "bash",
      "--expect-args",
      '{"command":"ls"}',
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(pass.code, 0, pass.stdout + pass.stderr);
  const passBody = parseJsonObject(pass.stdout);
  assert.deepEqual((passBody.data as Record<string, unknown>).assertions, [
    { name: 'tools: called bash with {"command":"ls"}', passed: true },
  ]);
  const passSummary = readSummary(run);
  assert.equal(passSummary.passed, true);
  assert.deepEqual(
    (passSummary.assertions as Array<Record<string, unknown>>).map((entry) => ({
      name: entry.name,
      passed: entry.passed,
    })),
    [{ name: 'tools: called bash with {"command":"ls"}', passed: true }],
  );

  const fail = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--expect-called", "write"],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(fail.code, 1, fail.stdout + fail.stderr);
  const failBody = parseJsonObject(fail.stdout);
  assert.equal(failBody.ok, false);
  const failSummary = readSummary(run);
  assert.equal(failSummary.passed, false);
  const assertions = failSummary.assertions as Array<Record<string, unknown>>;
  assert.equal(assertions.length, 2);
  assert.equal(assertions[1]?.name, "tools: called write");
  assert.equal(assertions[1]?.passed, false);
});

test("Story 4: malformed --expect-args JSON exits 2 usage naming the value before recording assertions", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const stop = await spawnCli(["omp", "stop", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  for (const bad of ["[]", '"text"', "42", "null", "{not json"]) {
    const result = await spawnCli(
      [
        "omp",
        "tools",
        "--run",
        run.runId,
        "--expect-called",
        "write",
        "--expect-args",
        bad,
      ],
      { cwd: run.cwd, env: run.env },
    );
    assert.equal(result.code, 2, `${bad}: ${result.stdout}${result.stderr}`);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "omp tools");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.ok((error.message as string).includes(bad), error.message as string);
    assert.equal(error.fix, "omp-verify omp tools --help");
  }
  const summary = readSummary(run);
  assert.deepEqual(summary.assertions, []);
});

test("Story 4: --expect-args without a preceding --expect-called or twice for one call exits 2 usage", async (t) => {
  const run = await launchToolsRun();
  t.after(() => killRecorded(run.home));
  const stop = await spawnCli(["omp", "stop", "--run", run.runId], {
    cwd: run.cwd,
    env: run.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const orphan = await spawnCli(
    ["omp", "tools", "--run", run.runId, "--expect-args", '{"command":"ls"}'],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(orphan.code, 2, orphan.stdout + orphan.stderr);
  const orphanBody = parseJsonObject(orphan.stdout);
  assert.equal(orphanBody.ok, false);
  const orphanError = orphanBody.error as Record<string, unknown>;
  assert.equal(orphanError.code, "usage");
  assert.ok(
    (orphanError.message as string).includes('{"command":"ls"}'),
    orphanError.message as string,
  );
  assert.equal(orphanError.fix, "omp-verify omp tools --help");

  const twice = await spawnCli(
    [
      "omp",
      "tools",
      "--run",
      run.runId,
      "--expect-called",
      "bash",
      "--expect-args",
      '{"command":"ls"}',
      "--expect-args",
      '{"command":"pwd"}',
    ],
    { cwd: run.cwd, env: run.env },
  );
  assert.equal(twice.code, 2, twice.stdout + twice.stderr);
  const twiceBody = parseJsonObject(twice.stdout);
  assert.equal(twiceBody.ok, false);
  const twiceError = twiceBody.error as Record<string, unknown>;
  assert.equal(twiceError.code, "usage");
  assert.ok(
    (twiceError.message as string).includes('{"command":"pwd"}'),
    twiceError.message as string,
  );
  assert.equal(twiceError.fix, "omp-verify omp tools --help");

  const summary = readSummary(run);
  assert.deepEqual(summary.assertions, []);
});

test("Story 4/15: omp tools --help lists call fields, expect options, assertion names, MCP-as-bash note, and the example", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "tools", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  const options = data.options as Array<Record<string, unknown>>;
  const byName = new Map(
    options.map((option) => [option.name as string, option]),
  );
  for (const name of [
    "--run",
    "--prompt",
    "--subagent",
    "--all",
    "--expect-called",
    "--expect-args",
    "--expect-no-error",
  ]) {
    const option = byName.get(name);
    assert.ok(option !== undefined, `missing option ${name}`);
    assert.equal(typeof option.description, "string");
    assert.ok((option.description as string).length > 0, `${name} description empty`);
  }
  const helpText = JSON.stringify(data);
  for (const field of CallKeys) {
    assert.ok(helpText.includes(field), `help must document call field ${field}`);
  }
  const summary = data.summary as string;
  assert.ok(summary.includes("via"), `help summary must document via: ${summary}`);
  assert.ok(
    summary.includes('"bash" when the call was a bash tool-command dispatch'),
    `help summary must state via is "bash" on bash dispatch: ${summary}`,
  );
  assert.ok(
    summary.includes("absent otherwise"),
    `help summary must state via is absent otherwise: ${summary}`,
  );
  const lower = helpText.toLowerCase();
  assert.ok(lower.includes("mcp"), "help must mention MCP tools");
  assert.ok(
    lower.includes("mcp and other host tools run as bash") ||
      lower.includes("mcp/host tools run as bash") ||
      lower.includes("mcp and host tools run as bash"),
    "help must note MCP/host tools run as bash",
  );
  assert.ok(helpText.includes("tools: called <name>"), helpText);
  assert.ok(helpText.includes("tools: called <name> with <json>"), helpText);
  assert.ok(helpText.includes("tools: no error"), helpText);
  const examples = data.examples as string[];
  assert.ok(
    examples.some(
      (example) =>
        example.startsWith("omp-verify omp tools --run ") &&
        example.includes(
          "--expect-called bash --expect-args '{\"command\":\"ls\"}'",
        ),
    ),
    `examples: ${JSON.stringify(examples)}`,
  );
});

test("Story 4/15: omp --help lists the tools command", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  const data = body.data as Record<string, unknown>;
  const subcommands = data.subcommands as Array<Record<string, unknown>>;
  assert.ok(
    subcommands.some((entry) => entry.name === "tools"),
    `omp --help subcommands: ${JSON.stringify(subcommands)}`,
  );
});
