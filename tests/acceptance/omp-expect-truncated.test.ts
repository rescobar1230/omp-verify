import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  BASIC_SCENARIO_PATH,
  killRecorded,
  launchFake,
  makeTempGitRepo,
  ompEnv,
  parseJsonObject,
  spawnCli,
  writeConfig,
} from "../helpers.ts";

type Json = Record<string, unknown>;

const basic = JSON.parse(readFileSync(BASIC_SCENARIO_PATH, "utf8")) as { responses: Json };

const MAX_LOG_BYTES = 20000;

function call(toolCallId: string, command: string, isError: boolean) {
  return [
    { type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } },
    { type: "tool_execution_end", toolCallId, toolName: "bash", result: null, isError },
  ];
}

function lifecycle(id: string, agent: string, status: string) {
  return { type: "subagent_lifecycle", payload: { id, agent, status } };
}

/**
 * A main-session call that succeeds, a call of the subagent `worker-1` that
 * fails, and two subagents. Everything from the oversized frame on is dropped:
 * a failing main-session call and, unless `workerDone`, the end of `worker-1`.
 */
function truncatingFrames(workerDone: boolean): Json[] {
  const workerEnd = lifecycle("worker-1", "worker", "completed");
  return [
    ...call("call-ok", "ls", false),
    lifecycle("worker-1", "worker", "started"),
    lifecycle("reviewer-1", "reviewer", "started"),
    ...call("call-bad", "false", true).map((event) => ({
      type: "subagent_event",
      payload: { id: "worker-1", event },
    })),
    ...(workerDone ? [workerEnd] : []),
    lifecycle("reviewer-1", "reviewer", "completed"),
    { type: "tool_execution_update", text: "x".repeat(MAX_LOG_BYTES) },
    ...call("call-late", "false", true),
    ...(workerDone ? [] : [workerEnd]),
  ];
}

async function start(t: TestContext, frames: Json[], maxLogBytes: number) {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = makeTempGitRepo(join(dirname(testEnv.home), "caller"));
  writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { maxLogBytes },
  });
  const launched = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      ...basic,
      responses: { ...basic.responses, prompt: { success: true, data: null } },
      onPrompt: [
        [
          ...frames.map((frame) => ({ frame })),
          {
            frame: {
              type: "prompt_result",
              id: "{{id}}",
              agentInvoked: true,
              status: "completed",
              sessionSettled: false,
            },
          },
          { frame: { type: "session_settled" } },
        ],
      ],
    },
  });
  assert.equal(launched.result.code, 0, launched.result.stdout + launched.result.stderr);
  const { runId, runDir } = launched.body.data as { runId: string; runDir: string };

  const cli = async (...args: string[]) => {
    const result = await spawnCli(args, { cwd, env: testEnv.env });
    const body = parseJsonObject(result.stdout);
    const error = body.error as { message: string; context: Json } | undefined;
    return {
      code: result.code,
      stdout: result.stdout,
      data: body.data as Json,
      message: error?.message ?? "",
      context: error?.context ?? {},
    };
  };
  const prompt = await cli("omp", "prompt", "--run", runId, "--", "hi");
  assert.equal(prompt.code, 0, prompt.stdout);

  const events = () =>
    readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Json);
  const marker = events().find((event) => event.type === "evidence_truncated");

  return {
    tools: (...args: string[]) => cli("omp", "tools", "--run", runId, ...args),
    subagents: (...args: string[]) => cli("omp", "subagents", "--run", runId, ...args),
    events,
    truncated: marker === undefined ? undefined : { seq: marker.seq as number, maxLogBytes },
    note: `; evidence log truncated at seq ${String(marker?.seq)}`,
  };
}

test("Story 7: on a truncated log --expect-no-error fails, with and without a found failing call", async (t) => {
  const run = await start(t, truncatingFrames(false), MAX_LOG_BYTES);
  assert.ok(run.truncated, "the log has a marker");

  const listed = await run.tools();
  assert.equal(listed.code, 0, listed.stdout);
  assert.deepEqual(listed.data.evidenceTruncated, run.truncated);
  const calls = listed.data.calls as Json[];
  assert.deepEqual(calls.map((entry) => entry.toolCallId), ["call-ok"]);
  const promptId = calls[0]!.promptId as string;

  for (const filter of [[], ["--prompt", promptId]]) {
    const clean = await run.tools(...filter, "--expect-no-error");
    assert.equal(clean.code, 1, clean.stdout);
    assert.equal(
      clean.message,
      `Expectation failed: tools: no error: no call has isError true${run.note}`,
    );
    assert.deepEqual(clean.context.evidenceTruncated, run.truncated);
  }
  for (const filter of [["--subagent", "worker-1"], ["--all"], ["--all", "--prompt", promptId]]) {
    const failing = await run.tools(...filter, "--expect-no-error");
    assert.equal(failing.code, 1, failing.stdout);
    assert.equal(
      failing.message,
      `Expectation failed: tools: no error: calls with isError true: call-bad${run.note}`,
    );
  }
});

test("Story 7: on a truncated log --expect-called and --expect-args decide from the stored calls", async (t) => {
  const run = await start(t, truncatingFrames(false), MAX_LOG_BYTES);

  const passed = await run.tools("--expect-called", "bash", "--expect-args", '{"command":"ls"}');
  assert.equal(passed.code, 0, passed.stdout);
  assert.deepEqual(passed.data.evidenceTruncated, run.truncated);
  const called = await run.tools("--expect-called", "bash");
  assert.equal(called.code, 0, called.stdout);

  const missing = await run.tools("--expect-called", "write");
  assert.equal(missing.code, 1, missing.stdout);
  assert.ok(missing.message.endsWith(`no call named write${run.note}`), missing.message);
  const unmatched = await run.tools("--expect-called", "bash", "--expect-args", '{"command":"false"}');
  assert.equal(unmatched.code, 1, unmatched.stdout);
  assert.ok(unmatched.message.endsWith(run.note), unmatched.message);

  const details = run
    .events()
    .filter((event) => event.type === "assertion")
    .map((event) => event.detail as string);
  assert.deepEqual(details.slice(0, 2), ["matched call call-ok", "found call call-ok"]);
  assert.equal(details[2], `no call named write${run.note}`);
  assert.ok(details[3]?.endsWith(run.note), details[3]);
});

test("Story 8: on a truncated log --expect-none-running fails, with and without a found running subagent", async (t) => {
  for (const [workerDone, detail, status] of [
    [false, /^subagents: none running failed: worker-1\(worker\): spawned@\d+ → started@\d+;/, "started"],
    [true, /^subagents: none running failed: no subagent is running;/, "completed"],
  ] as const) {
    const run = await start(t, truncatingFrames(workerDone), MAX_LOG_BYTES);

    const listed = await run.subagents();
    assert.equal(listed.code, 0, listed.stdout);
    assert.deepEqual(listed.data.evidenceTruncated, run.truncated);
    const worker = (listed.data.subagents as Json[]).find((entry) => entry.id === "worker-1");
    assert.equal(worker?.status, status);

    const result = await run.subagents("--expect-none-running");
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.message, detail);
    assert.ok(result.message.endsWith(run.note), result.message);
    assert.deepEqual(result.context.evidenceTruncated, run.truncated);
    const [assertion] = result.context.assertions as { detail: string }[];
    assert.ok(assertion!.detail.endsWith(run.note), assertion!.detail);
    const recorded = run.events().filter((event) => event.type === "assertion");
    assert.equal(recorded.at(-1)?.detail, assertion!.detail);
  }
});

test("Story 8: on a truncated log --expect and --expect-order decide from the stored lifecycle", async (t) => {
  const run = await start(t, truncatingFrames(false), MAX_LOG_BYTES);

  const passed = await run.subagents(
    "--expect",
    "reviewer=completed",
    "--expect-order",
    "worker:started,reviewer:completed",
  );
  assert.equal(passed.code, 0, passed.stdout);
  for (const assertion of passed.data.assertions as { detail: string }[]) {
    assert.ok(!assertion.detail.includes("truncated"), assertion.detail);
  }

  for (const expectation of [
    ["--expect", "worker=completed"],
    ["--expect-order", "reviewer:completed,worker:started"],
  ]) {
    const failed = await run.subagents(...expectation);
    assert.equal(failed.code, 1, failed.stdout);
    assert.ok(failed.message.endsWith(run.note), failed.message);
  }
});

test("Story 7 and 8: without a marker evidenceTruncated is absent", async (t) => {
  const run = await start(t, truncatingFrames(true), 67108864);
  assert.equal(run.truncated, undefined);

  for (const result of [await run.tools(), await run.subagents()]) {
    assert.equal(result.code, 0, result.stdout);
    assert.equal("evidenceTruncated" in result.data, false);
  }
  for (const result of [
    await run.tools("--expect-called", "write"),
    await run.subagents("--expect", "worker=aborted"),
  ]) {
    assert.equal(result.code, 1, result.stdout);
    assert.equal("evidenceTruncated" in result.context, false);
    assert.equal(result.message.includes("truncated"), false);
  }
});

test("Story 7 and 8: the help of the absence expectations says they fail on a truncated log", async (t) => {
  const run = await start(t, [], 67108864);
  for (const [help, flag] of [
    [await run.tools("--help"), "--expect-no-error"],
    [await run.subagents("--help"), "--expect-none-running"],
  ] as const) {
    const options = help.data.options as { name: string; description: string }[];
    const description = options.find((option) => option.name === flag)?.description ?? "";
    assert.match(description, /fails on a truncated log/);
  }
});
