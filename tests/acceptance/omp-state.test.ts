import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
} from "../helpers.ts";

const STATE_SCENARIO_PATH = fileURLToPath(
  new URL("../fakes/scenarios/state.json", import.meta.url),
);

const STATE_DATA = {
  contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
  queuedMessages: { steering: [], followUp: ["first", "second"] },
  isSettled: true,
  isStreaming: false,
  hasPendingAsyncWork: false,
  todoPhases: [
    {
      name: "Build",
      tasks: [
        { content: "Write tests", status: "completed" },
        { content: "Implement", status: "in_progress" },
      ],
    },
  ],
  model: { provider: "anthropic", id: "claude-haiku-4-5" },
  thinkingLevel: "high",
  sessionId: "sess-1",
};

const SNAPSHOT_KEYS = [
  "at",
  "contextUsage",
  "hasPendingAsyncWork",
  "isSettled",
  "isStreaming",
  "model",
  "queue",
  "raw",
  "runId",
  "seq",
  "sessionId",
  "thinkingLevel",
  "todoPhases",
].sort();

function readEvents(runDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readSummary(runDir: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
}

async function launchStateRun(
  cwd: string,
  env: NodeJS.ProcessEnv,
  scenario: string | Record<string, unknown> = STATE_SCENARIO_PATH,
): Promise<{ runId: string; runDir: string }> {
  const launch = await launchFake({ cwd, env, scenario });
  assert.equal(
    launch.result.code,
    0,
    `launch stdout: ${launch.result.stdout}\nlaunch stderr: ${launch.result.stderr}`,
  );
  const data = launch.body.data as Record<string, unknown>;
  return { runId: data.runId as string, runDir: data.runDir as string };
}

test("Story 6: omp state prints the full snapshot shape and records one state_snapshot whose seq is data.seq", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env);

  const result = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp state");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), SNAPSHOT_KEYS);
  assert.equal(data.runId, runId);
  assert.equal(typeof data.at, "string");
  assert.equal(typeof data.seq, "number");
  assert.deepEqual(data.raw, STATE_DATA);
  assert.deepEqual(data.contextUsage, STATE_DATA.contextUsage);
  assert.deepEqual(data.queue, {
    steering: [],
    followUp: ["first", "second"],
    count: 2,
  });
  assert.equal(data.isSettled, true);
  assert.equal(data.isStreaming, false);
  assert.equal(data.hasPendingAsyncWork, false);
  assert.deepEqual(data.todoPhases, STATE_DATA.todoPhases);
  assert.deepEqual(data.model, STATE_DATA.model);
  assert.equal(data.thinkingLevel, "high");
  assert.equal(data.sessionId, "sess-1");

  const snapshots = readEvents(runDir).filter(
    (event) => event.type === "state_snapshot",
  );
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.seq, data.seq);
  assert.deepEqual(snapshots[0]?.data, STATE_DATA);
});

test("Story 6: omp state prints null and [] for fields absent from omp's response", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: { success: true, data: {} },
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), SNAPSHOT_KEYS);
  assert.equal(data.contextUsage, null);
  assert.deepEqual(data.queue, { steering: [], followUp: [], count: 0 });
  assert.equal(data.isSettled, null);
  assert.equal(data.isStreaming, null);
  assert.equal(data.hasPendingAsyncWork, null);
  assert.deepEqual(data.todoPhases, []);
  assert.equal(data.model, null);
  assert.equal(data.thinkingLevel, null);
  assert.equal(data.sessionId, null);
  assert.deepEqual(data.raw, {});
});

test("Story 6: omp state --expect passes, returns assertions, and records them in summary.json", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env);

  const result = await spawnCli(
    ["omp", "state", "--run", runId, "--expect", "contextUsage.percent>=70"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  const expectedAssertions = [
    { name: "state: contextUsage.percent>=70", passed: true, detail: "75" },
  ];
  assert.deepEqual(data.assertions, expectedAssertions);

  const summary = readSummary(runDir);
  assert.deepEqual(summary.assertions, expectedAssertions);
  const assertionEvents = readEvents(runDir).filter(
    (event) => event.type === "assertion",
  );
  assert.equal(assertionEvents.length, 1);
  assert.deepEqual(assertionEvents[0]?.name, "state: contextUsage.percent>=70");
  assert.equal(assertionEvents[0]?.passed, true);
  assert.equal(assertionEvents[0]?.detail, "75");
});

test("Story 6: omp state rejects a malformed expectation with usage naming it and recording nothing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env);

  const result = await spawnCli(
    ["omp", "state", "--run", runId, "--expect", "contextUsage.percent"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp state");
  const error = body.error as { code: string; message: string; fix: string };
  assert.equal(error.code, "usage");
  assert.equal(
    error.message,
    "Malformed expectation contextUsage.percent; expected <path><op><value>, e.g. contextUsage.percent>=0.7",
  );
  assert.equal(error.fix, "omp-verify omp state --help");
  assert.equal(
    readEvents(runDir).filter((event) => event.type === "state_snapshot").length,
    0,
  );
});

test("Story 6: omp state --expect failure exits 1 check_failed naming the expectation and actual value", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: { success: true, data: { ...STATE_DATA, isSettled: false } },
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    ["omp", "state", "--run", runId, "--expect", "isSettled=true"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp state");
  const error = body.error as {
    code: string;
    message: string;
    fix: string;
    context: Record<string, unknown>;
  };
  assert.equal(error.code, "check_failed");
  assert.ok(error.message.includes("state: isSettled=true"), error.message);
  assert.ok(error.message.includes("false"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId}`);
  assert.equal(error.context.runId, runId);
  assert.equal(error.context.isSettled, false);
  assert.deepEqual(error.context.assertions, [
    { name: "state: isSettled=true", passed: false, detail: "false" },
  ]);
  assert.deepEqual(readSummary(runDir).assertions, [
    { name: "state: isSettled=true", passed: false, detail: "false" },
  ]);
  assert.equal(
    readEvents(runDir).filter((event) => event.type === "state_snapshot").length,
    1,
  );
});

test("Story 6: omp state --wait-for polls until the expectation holds and records only the matching snapshot", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: [
        { success: true, data: { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } } },
        { success: true, data: { contextUsage: { tokens: 40, contextWindow: 100, percent: 40 } } },
        { success: true, data: { contextUsage: { tokens: 80, contextWindow: 100, percent: 80 } } },
      ],
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    [
      "omp",
      "state",
      "--run",
      runId,
      "--wait-for",
      "contextUsage.percent>=70",
      "--timeout",
      "5",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(data.contextUsage, {
    tokens: 80,
    contextWindow: 100,
    percent: 80,
  });
  const expectedAssertions = [
    { name: "state: contextUsage.percent>=70", passed: true, detail: "80" },
  ];
  assert.deepEqual(data.assertions, expectedAssertions);
  const snapshots = readEvents(runDir).filter(
    (event) => event.type === "state_snapshot",
  );
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.seq, data.seq);
  assert.deepEqual(
    (snapshots[0]?.data as Record<string, unknown>).contextUsage,
    { tokens: 80, contextWindow: 100, percent: 80 },
  );
  assert.deepEqual(readSummary(runDir).assertions, expectedAssertions);
});

test("Story 6: omp state --wait-for timeout exits 1 naming the expectation and last actual value and records one snapshot", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: {
        success: true,
        data: { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } },
      },
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    [
      "omp",
      "state",
      "--run",
      runId,
      "--wait-for",
      "contextUsage.percent>=70",
      "--timeout",
      "1",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as {
    code: string;
    message: string;
    fix: string;
    context: Record<string, unknown>;
  };
  assert.equal(error.code, "check_failed");
  assert.ok(error.message.includes("state: contextUsage.percent>=70"), error.message);
  assert.ok(error.message.includes("10"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId}`);
  assert.equal(error.context.runId, runId);
  assert.deepEqual(error.context.contextUsage, {
    tokens: 10,
    contextWindow: 100,
    percent: 10,
  });
  const expectedAssertions = [
    { name: "state: contextUsage.percent>=70", passed: false, detail: "10" },
  ];
  assert.deepEqual(error.context.assertions, expectedAssertions);
  assert.deepEqual(readSummary(runDir).assertions, expectedAssertions);
  const snapshots = readEvents(runDir).filter(
    (event) => event.type === "state_snapshot",
  );
  assert.equal(snapshots.length, 1);
  assert.deepEqual(
    (snapshots[0]?.data as Record<string, unknown>).contextUsage,
    { tokens: 10, contextWindow: 100, percent: 10 },
  );
});

test("Story 6: omp state --wait-for treats a slow get_state past the deadline as expiry and records the last snapshot", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: [
        {
          success: true,
          data: {
            ...STATE_DATA,
            contextUsage: { tokens: 10, contextWindow: 100, percent: 10 },
          },
        },
        {
          success: true,
          data: {
            ...STATE_DATA,
            contextUsage: { tokens: 20, contextWindow: 100, percent: 20 },
          },
          delayMs: 3000,
        },
      ],
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    [
      "omp",
      "state",
      "--run",
      runId,
      "--wait-for",
      "contextUsage.percent>=70",
      "--timeout",
      "1",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as {
    code: string;
    message: string;
    fix: string;
    context: Record<string, unknown>;
  };
  assert.equal(error.code, "check_failed");
  assert.ok(error.message.includes("state: contextUsage.percent>=70"), error.message);
  assert.ok(error.message.includes("10"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId}`);
  assert.equal(error.context.runId, runId);
  assert.deepEqual(error.context.contextUsage, {
    tokens: 10,
    contextWindow: 100,
    percent: 10,
  });
  const expectedAssertions = [
    { name: "state: contextUsage.percent>=70", passed: false, detail: "10" },
  ];
  assert.deepEqual(error.context.assertions, expectedAssertions);
  assert.deepEqual(readSummary(runDir).assertions, expectedAssertions);
  const snapshots = readEvents(runDir).filter(
    (event) => event.type === "state_snapshot",
  );
  assert.equal(snapshots.length, 1);
  assert.deepEqual(
    (snapshots[0]?.data as Record<string, unknown>).contextUsage,
    { tokens: 10, contextWindow: 100, percent: 10 },
  );
});

test("Story 6: omp state --wait-for retries a get_state host timeout before a >10 s deadline and expires after it", { timeout: 30000 }, async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: [
        {
          success: true,
          data: {
            ...STATE_DATA,
            contextUsage: { tokens: 10, contextWindow: 100, percent: 10 },
          },
        },
        {
          success: true,
          data: {
            ...STATE_DATA,
            contextUsage: { tokens: 20, contextWindow: 100, percent: 20 },
          },
          delayMs: 13000,
        },
      ],
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    [
      "omp",
      "state",
      "--run",
      runId,
      "--wait-for",
      "contextUsage.percent>=70",
      "--timeout",
      "11",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as {
    code: string;
    message: string;
    fix: string;
    context: Record<string, unknown>;
  };
  assert.equal(error.code, "check_failed");
  assert.ok(error.message.includes("state: contextUsage.percent>=70"), error.message);
  assert.ok(error.message.includes("10"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId}`);
  assert.equal(error.context.runId, runId);
  assert.deepEqual(error.context.contextUsage, {
    tokens: 10,
    contextWindow: 100,
    percent: 10,
  });
  const expectedAssertions = [
    { name: "state: contextUsage.percent>=70", passed: false, detail: "10" },
  ];
  assert.deepEqual(error.context.assertions, expectedAssertions);
  assert.deepEqual(readSummary(runDir).assertions, expectedAssertions);
  const snapshots = readEvents(runDir).filter(
    (event) => event.type === "state_snapshot",
  );
  assert.equal(snapshots.length, 1);
  assert.deepEqual(
    (snapshots[0]?.data as Record<string, unknown>).contextUsage,
    { tokens: 10, contextWindow: 100, percent: 10 },
  );
});

test("Story 6: omp state --wait-for slow get_state past the deadline with no snapshot fails naming the expectation and records nothing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: { success: true, data: STATE_DATA, delayMs: 3000 },
    },
    onStdinClose: { exitCode: 0 },
  });

  const result = await spawnCli(
    [
      "omp",
      "state",
      "--run",
      runId,
      "--wait-for",
      "contextUsage.percent>=70",
      "--timeout",
      "1",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as {
    code: string;
    message: string;
    fix: string;
    context: Record<string, unknown>;
  };
  assert.equal(error.code, "check_failed");
  assert.ok(error.message.includes("state: contextUsage.percent>=70"), error.message);
  assert.ok(error.message.includes("no snapshot"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId}`);
  assert.equal(error.context.runId, runId);
  const events = readEvents(runDir);
  assert.equal(
    events.filter((event) => event.type === "state_snapshot").length,
    0,
  );
  assert.equal(events.filter((event) => event.type === "assertion").length, 0);
  assert.deepEqual(readSummary(runDir).assertions, []);
});

test("Story 6: omp state --history lists every recorded snapshot on a stopped run", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env);
  const first = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstSeq = (parseJsonObject(first.stdout).data as Record<string, unknown>).seq;
  const second = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  const secondSeq = (parseJsonObject(second.stdout).data as Record<string, unknown>).seq;
  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const result = await spawnCli(["omp", "state", "--run", runId, "--history"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp state");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["runId", "snapshots"]);
  assert.equal(data.runId, runId);
  const snapshots = data.snapshots as Array<Record<string, unknown>>;
  assert.equal(snapshots.length, 2);
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.seq),
    [firstSeq, secondSeq],
  );
  for (const snapshot of snapshots) {
    assert.deepEqual(Object.keys(snapshot).sort(), SNAPSHOT_KEYS);
    assert.equal(snapshot.runId, runId);
    assert.equal(typeof snapshot.at, "string");
    assert.deepEqual(snapshot.raw, STATE_DATA);
    assert.deepEqual(snapshot.contextUsage, STATE_DATA.contextUsage);
    assert.deepEqual(snapshot.queue, {
      steering: [],
      followUp: ["first", "second"],
      count: 2,
    });
  }
  assert.equal(
    readEvents(runDir).filter((event) => event.type === "state_snapshot").length,
    2,
  );
});

test("Story 6: plain omp state on a stopped run exits 2 precondition naming the exit code and --history fix", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const { runId, runDir } = await launchStateRun(cwd, testEnv.env, {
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
      get_state: { success: true, data: STATE_DATA },
    },
    onStdinClose: { exitCode: 3 },
  });
  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const result = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp state");
  const error = body.error as { code: string; message: string; fix: string };
  assert.equal(error.code, "precondition");
  assert.ok(error.message.includes("omp exited with code 3"), error.message);
  assert.equal(error.fix, `omp-verify omp state --run ${runId} --history`);
  assert.equal(
    readEvents(runDir).filter((event) => event.type === "state_snapshot").length,
    0,
  );
});

test("Story 6: omp state --help lists the printed fields and expectation grammar, and omp --help lists state", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const result = await spawnCli(["omp", "state", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify omp state [options]");
  const summary = data.summary as string;
  for (const field of [
    "runId",
    "at",
    "seq",
    "contextUsage",
    "queue",
    "isSettled",
    "isStreaming",
    "hasPendingAsyncWork",
    "todoPhases",
    "model",
    "thinkingLevel",
    "sessionId",
    "raw",
  ]) {
    assert.ok(summary.includes(field), `summary missing ${field}: ${summary}`);
  }
  const options = data.options as Array<Record<string, unknown>>;
  const names = options.map((option) => option.name);
  for (const name of ["--run", "--expect", "--wait-for", "--timeout", "--history"]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  for (const option of options) {
    assert.ok(Object.hasOwn(option, "default"), `missing default on ${String(option.name)}`);
    assert.equal(typeof option.description, "string");
    assert.ok((option.description as string).length > 0);
  }
  const expectOption = options.find((option) => option.name === "--expect");
  const expectDescription = expectOption?.description as string;
  assert.ok(expectDescription.includes("<path><op><value>"), expectDescription);
  for (const op of ["=", "!=", ">=", "<=", ">", "<"]) {
    assert.ok(expectDescription.includes(op), `missing op ${op}: ${expectDescription}`);
  }
  assert.ok(expectDescription.includes("JSON"), expectDescription);
  assert.ok(expectDescription.includes("percent"), expectDescription);
  const examples = data.examples as string[];
  assert.ok(
    examples.some((example) => example.includes("--expect contextUsage.percent>=0.7")),
    JSON.stringify(examples),
  );
  assert.ok(
    examples.some((example) => example.includes("--wait-for")),
    JSON.stringify(examples),
  );
  assert.ok(
    examples.some((example) => example.includes("--history")),
    JSON.stringify(examples),
  );

  const groupResult = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(groupResult.code, 0, groupResult.stdout + groupResult.stderr);
  const groupData = parseJsonObject(groupResult.stdout).data as Record<string, unknown>;
  const subcommands = groupData.subcommands as Array<Record<string, unknown>>;
  assert.ok(
    subcommands.some((entry) => entry.name === "state"),
    JSON.stringify(subcommands),
  );
});
