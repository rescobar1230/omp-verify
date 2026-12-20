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
  type OmpTestEnv,
} from "../helpers.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));

function scenarioPath(name: string): string {
  return join(SCENARIOS_DIR, name);
}

async function startSubagentRun(
  testEnv: OmpTestEnv,
): Promise<{ runId: string; runDir: string; cwd: string }> {
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("subagents.json"),
  });
  assert.equal(
    launch.result.code,
    0,
    `launch stdout: ${launch.result.stdout}\nlaunch stderr: ${launch.result.stderr}`,
  );
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const prompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  return { runId, runDir, cwd };
}

test("Story 15: omp --help lists the subagents command", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  const data = body.data as Record<string, unknown>;
  const subcommands = data.subcommands as Array<Record<string, unknown>>;
  assert.ok(
    subcommands.some((entry) => entry.name === "subagents"),
    `omp --help subcommands: ${JSON.stringify(subcommands)}`,
  );
});

test("Story 5/15: omp subagents --help documents lifecycle statuses, spawned mapping, and a stop-fence example", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "subagents", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify omp subagents [options]");
  const summary = data.summary as string;
  for (const status of ["spawned", "started", "completed", "aborted"]) {
    assert.ok(summary.includes(status), summary);
  }
  assert.ok(summary.includes("tool_execution_start"), summary);
  assert.ok(summary.includes("task"), summary);
  assert.ok(summary.includes("first lifecycle frame"), summary);
  assert.equal(summary.includes("\n"), false);

  const options = data.options as Array<Record<string, unknown>>;
  for (const name of [
    "--run",
    "--live",
    "--expect",
    "--expect-order",
    "--expect-none-running",
  ]) {
    assert.ok(
      options.some((option) => option.name === name),
      `missing ${name}: ${JSON.stringify(options)}`,
    );
  }
  const expectOrder = options.find((option) => option.name === "--expect-order");
  assert.ok(expectOrder !== undefined);
  assert.ok(
    (expectOrder.description as string).includes("<a>:<status>,<b>:<status>"),
    expectOrder.description as string,
  );

  const examples = data.examples as string[];
  assert.ok(
    examples.some((example) =>
      example.includes("--expect-order worker:aborted,reviewer:started"),
    ),
    JSON.stringify(examples),
  );
});

test("Story 5: omp subagents returns subagent lifecycles and progress frame counts as JSON", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, cwd } = await startSubagentRun(testEnv);

  const result = await spawnCli(["omp", "subagents", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp subagents");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.runId, runId);
  assert.equal("assertions" in data, false);
  assert.equal("registry" in data, false);
  assert.deepEqual(data.progressFrames, { "worker-1": 2, "reviewer-1": 1 });

  const subagents = data.subagents as Array<Record<string, unknown>>;
  assert.deepEqual(subagents.map((entry) => entry.id), [
    "worker-1",
    "reviewer-1",
  ]);
  assert.deepEqual(subagents.map((entry) => entry.agent), [
    "worker",
    "reviewer",
  ]);
  assert.deepEqual(subagents.map((entry) => entry.index), [0, 1]);
  assert.deepEqual(subagents.map((entry) => entry.parentToolCallId), [
    "call-task-1",
    "call-task-1",
  ]);
  assert.deepEqual(subagents.map((entry) => entry.detached), [false, false]);
  assert.deepEqual(subagents.map((entry) => entry.sessionFile), [
    "/sessions/worker.jsonl",
    "/sessions/reviewer.jsonl",
  ]);
  assert.deepEqual(subagents.map((entry) => entry.status), [
    "completed",
    "aborted",
  ]);
  assert.deepEqual(
    subagents.map((entry) =>
      (entry.lifecycle as Array<Record<string, unknown>>).map(
        (lifecycleEntry) => lifecycleEntry.status,
      ),
    ),
    [
      ["spawned", "started", "completed"],
      ["spawned", "started", "aborted"],
    ],
  );
  for (const subagent of subagents) {
    const lifecycle = subagent.lifecycle as Array<Record<string, unknown>>;
    for (const entry of lifecycle) {
      assert.equal(typeof entry.at, "string");
      assert.equal(typeof entry.seq, "number");
    }
    const seqs = lifecycle.map((entry) => entry.seq as number);
    assert.ok(seqs[0]! < seqs[1]!, JSON.stringify(seqs));
    assert.ok(seqs[1]! < seqs[2]!, JSON.stringify(seqs));
  }
});

test("Story 5: omp subagents --expect passes and records each assertion in summary.json", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, runDir, cwd } = await startSubagentRun(testEnv);

  const result = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      runId,
      "--expect",
      "worker=completed",
      "--expect",
      "reviewer=aborted",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp subagents");
  const data = body.data as Record<string, unknown>;
  const assertions = data.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    assertions.map((entry) => ({
      name: entry.name,
      passed: entry.passed,
    })),
    [
      { name: "subagents: worker=completed", passed: true },
      { name: "subagents: reviewer=aborted", passed: true },
    ],
  );
  assert.ok(
    (assertions[0]?.detail as string).includes("worker-1(worker): spawned@"),
    assertions[0]?.detail as string,
  );
  assert.ok(
    (assertions[1]?.detail as string).includes("reviewer-1(reviewer): spawned@"),
    assertions[1]?.detail as string,
  );

  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const summaryAssertions = summary.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    summaryAssertions.map((entry) => ({
      name: entry.name,
      passed: entry.passed,
    })),
    [
      { name: "subagents: worker=completed", passed: true },
      { name: "subagents: reviewer=aborted", passed: true },
    ],
  );
});

test("Story 5: omp subagents --expect failure exits 1 naming the expectation and lifecycle", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, runDir, cwd } = await startSubagentRun(testEnv);

  const result = await spawnCli(
    ["omp", "subagents", "--run", runId, "--expect", "reviewer=completed"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp subagents");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.fix, `omp-verify evidence --run ${runId}`);
  const message = error.message as string;
  assert.ok(message.includes("subagents: reviewer=completed"), message);
  assert.ok(message.includes("reviewer-1(reviewer): spawned@"), message);
  assert.ok(message.includes("aborted@"), message);

  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const summaryAssertions = summary.assertions as Array<Record<string, unknown>>;
  assert.equal(summaryAssertions.length, 1);
  assert.equal(summaryAssertions[0]?.name, "subagents: reviewer=completed");
  assert.equal(summaryAssertions[0]?.passed, false);
  assert.ok(
    (summaryAssertions[0]?.detail as string).includes("reviewer-1(reviewer)"),
    summaryAssertions[0]?.detail as string,
  );
});

test("Story 5: omp subagents --expect-order fails when the matching entries are out of seq order", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, cwd } = await startSubagentRun(testEnv);

  const failed = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      runId,
      "--expect-order",
      "worker:completed,reviewer:started",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(failed.code, 1, failed.stdout + failed.stderr);
  const failedBody = parseJsonObject(failed.stdout);
  const failedError = failedBody.error as Record<string, unknown>;
  assert.equal(failedError.code, "check_failed");
  assert.equal(failedError.fix, `omp-verify evidence --run ${runId}`);
  const failedMessage = failedError.message as string;
  assert.ok(
    failedMessage.includes("subagents: order worker:completed,reviewer:started"),
    failedMessage,
  );
  assert.ok(failedMessage.includes("worker-1(worker)"), failedMessage);
  assert.ok(failedMessage.includes("reviewer-1(reviewer)"), failedMessage);

  const passed = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      runId,
      "--expect-order",
      "worker:started,reviewer:started",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  const passedBody = parseJsonObject(passed.stdout);
  const passedData = passedBody.data as Record<string, unknown>;
  const assertions = passedData.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    assertions.map((entry) => ({
      name: entry.name,
      passed: entry.passed,
    })),
    [
      {
        name: "subagents: order worker:started,reviewer:started",
        passed: true,
      },
    ],
  );
});

test("Story 5: omp subagents --expect-none-running passes when every subagent has finished", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, runDir, cwd } = await startSubagentRun(testEnv);

  const result = await spawnCli(
    ["omp", "subagents", "--run", runId, "--expect-none-running"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  const data = body.data as Record<string, unknown>;
  const assertions = data.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(assertions, [
    {
      name: "subagents: none running",
      passed: true,
      detail: "no subagent is running",
    },
  ]);

  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const summaryAssertions = summary.assertions as Array<Record<string, unknown>>;
  assert.equal(summaryAssertions.length, 1);
  assert.equal(summaryAssertions[0]?.name, "subagents: none running");
  assert.equal(summaryAssertions[0]?.passed, true);
});

test("Story 5: omp subagents rejects malformed expectations as usage before touching the run", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const badExpect = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      "ov-20260101T000000-abcdef",
      "--expect",
      "worker",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(badExpect.code, 2, badExpect.stdout + badExpect.stderr);
  const expectBody = parseJsonObject(badExpect.stdout);
  assert.equal(expectBody.ok, false);
  assert.equal(expectBody.command, "omp subagents");
  const expectError = expectBody.error as Record<string, unknown>;
  assert.equal(expectError.code, "usage");
  assert.equal(expectError.fix, "omp-verify omp subagents --help");
  assert.ok((expectError.message as string).includes("worker"), expectError.message as string);
  assert.ok(
    (expectError.message as string).includes("<id-or-agent>=<status>"),
    expectError.message as string,
  );

  const badOrder = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      "ov-20260101T000000-abcdef",
      "--expect-order",
      "worker:completed",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(badOrder.code, 2, badOrder.stdout + badOrder.stderr);
  const orderBody = parseJsonObject(badOrder.stdout);
  const orderError = orderBody.error as Record<string, unknown>;
  assert.equal(orderError.code, "usage");
  assert.ok(
    (orderError.message as string).includes("worker:completed"),
    orderError.message as string,
  );
  assert.ok(
    (orderError.message as string).includes("<a>:<status>,<b>:<status>"),
    orderError.message as string,
  );
});

test("Story 5: omp subagents --live on a running run returns the host registry", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, cwd } = await startSubagentRun(testEnv);

  const result = await spawnCli(["omp", "subagents", "--run", runId, "--live"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(data.registry, [
    {
      id: "worker-1",
      agent: "worker",
      status: "completed",
      sessionFile: "/sessions/worker.jsonl",
    },
    {
      id: "reviewer-1",
      agent: "reviewer",
      status: "aborted",
      sessionFile: "/sessions/reviewer.jsonl",
    },
  ]);
  assert.equal((data.subagents as unknown[]).length, 2);
});

test("Story 5: omp subagents --live on a stopped run exits 2 precondition before recording", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { runId, runDir, cwd } = await startSubagentRun(testEnv);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const live = await spawnCli(
    [
      "omp",
      "subagents",
      "--run",
      runId,
      "--live",
      "--expect",
      "worker=completed",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(live.code, 2, live.stdout + live.stderr);
  const body = parseJsonObject(live.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp subagents");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.equal(error.fix, "drop --live, or launch a new run");

  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual(summary.assertions, []);

  const offline = await spawnCli(["omp", "subagents", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(offline.code, 0, offline.stdout + offline.stderr);
  const offlineBody = parseJsonObject(offline.stdout);
  const offlineData = offlineBody.data as Record<string, unknown>;
  assert.equal((offlineData.subagents as unknown[]).length, 2);
});
