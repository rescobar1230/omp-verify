import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import {
  FAKE_OMP_BIN,
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
  waitUntil,
  writeConfig,
} from "../helpers.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));

function scenarioPath(name: string): string {
  return join(SCENARIOS_DIR, name);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function readRecords(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("Story 14: omp launch rejects --max-cost 0 and --max-time -1 with usage naming the option", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  for (const [option, value] of [
    ["--max-cost", "0"],
    ["--max-time", "-1"],
  ] as const) {
    const result = await spawnCli(
      ["omp", "launch", "--omp-bin", FAKE_OMP_BIN, option, value],
      { cwd, env: testEnv.env },
    );
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "omp launch");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.ok(
      (error.message as string).includes(option),
      `message must name ${option}: ${String(error.message)}`,
    );
  }
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 14: non-positive launch.maxCostUsd and launch.maxTimeSec in repo config exit 2 naming the config path", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  for (const [key, value] of [
    ["maxCostUsd", 0],
    ["maxTimeSec", -5],
  ] as const) {
    const configPath = writeConfig(cwd, {
      driver: { name: "omp-verify", version: "0.1.0" },
      launch: { [key]: value },
    });
    const result = await spawnCli(
      ["omp", "launch", "--omp-bin", FAKE_OMP_BIN],
      { cwd, env: testEnv.env },
    );
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.ok(
      (error.message as string).includes(configPath),
      `message must name config path ${configPath}: ${String(error.message)}`,
    );
    assert.ok(
      (error.message as string).includes(`launch.${key}`),
      `message must name launch.${key}: ${String(error.message)}`,
    );
  }
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 9: omp launch prints data.caps and stores state.json omp.caps with option, config, and default sources", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const checkLaunch = async (
    args: string[],
    expected: Record<string, unknown>,
  ): Promise<void> => {
    const launch = await launchFake({ cwd, env: testEnv.env, args });
    assert.equal(
      launch.result.code,
      0,
      launch.result.stdout + launch.result.stderr,
    );
    const data = launch.body.data as Record<string, unknown>;
    assert.deepEqual(data.caps, expected);
    const runId = data.runId as string;
    const runDir = data.runDir as string;
    const state = readJson(join(runDir, "state.json"));
    const omp = state.omp as Record<string, unknown>;
    assert.deepEqual(omp.caps, expected);
    const stop = await spawnCli(["omp", "stop", "--run", runId], {
      cwd,
      env: testEnv.env,
    });
    assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  };

  await checkLaunch([], {
    maxCostUsd: 0.5,
    maxTimeSec: 600,
    source: { cost: "default", time: "default" },
  });

  writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { maxCostUsd: 1.25, maxTimeSec: 120 },
  });
  await checkLaunch([], {
    maxCostUsd: 1.25,
    maxTimeSec: 120,
    source: { cost: "config", time: "config" },
  });

  await checkLaunch(["--max-cost", "0.25", "--max-time", "90"], {
    maxCostUsd: 0.25,
    maxTimeSec: 90,
    source: { cost: "option", time: "option" },
  });
});

test("Story 9: cost_cap prompt_result exits 1 naming USD 0.5 and records spend and cap_hit", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-cost-cap.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const eventsPath = join(runDir, "evidence", "events.jsonl");

  const first = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "first"],
    { cwd, env: testEnv.env },
  );
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstData = (parseJsonObject(first.stdout).data as Record<string, unknown>);
  assert.equal(firstData.spendUsd, 0.12);

  let events = readRecords(eventsPath);
  const statsRequests = events.filter(
    (event) =>
      event.type === "rpc_in" &&
      typeof event.command === "object" &&
      event.command !== null &&
      (event.command as Record<string, unknown>).type === "get_session_stats",
  );
  assert.equal(statsRequests.length, 1);
  assert.deepEqual(
    events
      .filter((event) => event.type === "spend")
      .map((event) => event.spendUsd),
    [0.12],
  );

  const second = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "second"],
    { cwd, env: testEnv.env },
  );
  assert.equal(second.code, 1, second.stdout + second.stderr);
  const secondBody = parseJsonObject(second.stdout);
  assert.equal(secondBody.ok, false);
  assert.equal(secondBody.command, "omp prompt");
  const error = secondBody.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "spend cap of USD 0.5 reached");
  assert.equal(
    error.fix,
    "raise --max-cost or launch.maxCostUsd, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "cost");
  assert.equal(context.spendUsd, 0.51);

  events = readRecords(eventsPath);
  assert.deepEqual(
    events
      .filter((event) => event.type === "spend")
      .map((event) => event.spendUsd),
    [0.12, 0.51],
  );
  const capHits = events.filter((event) => event.type === "cap_hit");
  assert.equal(capHits.length, 1);
  assert.equal(capHits[0]?.cap, "cost");
  assert.equal(capHits[0]?.spendUsd, 0.51);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, false);
  assert.equal(summary.spendUsd, 0.51);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    assertions.filter((assertion) => assertion.name === "cap: cost"),
    [{ name: "cap: cost", passed: false }],
  );
});

test("Story 9: prompt with no numeric get_session_stats cost records spendUsd null", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-spend-null.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "hello"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 0, prompt.stdout + prompt.stderr);
  const data = parseJsonObject(prompt.stdout).data as Record<string, unknown>;
  assert.equal(data.spendUsd, null);
  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const spendEvents = events.filter((event) => event.type === "spend");
  assert.equal(spendEvents.length, 1);
  assert.equal(spendEvents[0]?.spendUsd, null);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, true);
  assert.equal(summary.spendUsd, null);
  assert.deepEqual(summary.assertions, []);
});

test("Story 9: run host backstop stops a fake that ignores --max-time and SIGTERM within 10 s and records cap_hit by driver", { timeout: 25000 }, async (t) => {
  const testEnv = ompEnv({ OMP_VERIFY_BACKSTOP_GRACE_SEC: "1" });
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-ignore.json"),
    args: ["--max-time", "1"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const state = readJson(join(runDir, "state.json"));
  const startedAt = Date.now();

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "12", "--", "hang"],
    { cwd, env: testEnv.env },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "wall-clock cap of 1 s reached");
  assert.equal(
    error.fix,
    "raise --max-time or launch.maxTimeSec, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "time");
  assert.equal(context.spendUsd, null);
  assert.ok(elapsed < 10000, `backstop took ${elapsed}ms`);

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const capHitIndex = events.findIndex((event) => event.type === "cap_hit");
  const exitIndex = events.findIndex((event) => event.type === "omp_exit");
  assert.ok(capHitIndex !== -1, JSON.stringify(events.map((event) => event.type)));
  assert.ok(exitIndex !== -1, JSON.stringify(events.map((event) => event.type)));
  assert.ok(capHitIndex < exitIndex);
  assert.equal(events[capHitIndex]?.cap, "time");
  assert.equal(events[capHitIndex]?.by, "driver");

  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, false);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.ok(
    assertions.some(
      (assertion) => assertion.name === "cap: time" && assertion.passed === false,
    ),
    JSON.stringify(assertions),
  );
  const pids = state.pids as Array<Record<string, unknown>>;
  for (const entry of pids) {
    await waitUntil(
      () => !procIdentity(entry.pid as number).alive,
      `the exit: recorded ${String(entry.role)} pid ${String(entry.pid)} must be dead within 3 s`,
    );
  }
});

test("Story 9: omp exiting at --max-time records cap_hit by omp and fails the in-flight prompt naming the wall-clock cap", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-omp-exit.json"),
    args: ["--max-time", "3"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "10", "--", "hi"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "wall-clock cap of 3 s reached");
  assert.equal(
    error.fix,
    "raise --max-time or launch.maxTimeSec, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "time");
  assert.equal(context.spendUsd, null);

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const exitIndex = events.findIndex((event) => event.type === "omp_exit");
  const capHitIndex = events.findIndex((event) => event.type === "cap_hit");
  assert.ok(exitIndex !== -1, JSON.stringify(events.map((event) => event.type)));
  assert.equal(capHitIndex, exitIndex + 1);
  assert.equal(events[capHitIndex]?.cap, "time");
  assert.equal(events[capHitIndex]?.by, "omp");

  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, false);
  assert.equal(summary.spendUsd, null);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.ok(
    assertions.some(
      (assertion) => assertion.name === "cap: time" && assertion.passed === false,
    ),
    JSON.stringify(assertions),
  );
});

test("Story 9: prompt timing out after the backstop recorded cap_hit exits naming the wall-clock cap", { timeout: 25000 }, async (t) => {
  const testEnv = ompEnv({ OMP_VERIFY_BACKSTOP_GRACE_SEC: "1" });
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-ignore.json"),
    args: ["--max-time", "1"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "4", "--", "hang"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "wall-clock cap of 1 s reached");
  assert.equal(
    error.fix,
    "raise --max-time or launch.maxTimeSec, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "time");

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const capHit = events.find((event) => event.type === "cap_hit");
  assert.equal(capHit?.cap, "time");
  assert.equal(capHit?.by, "driver");
  assert.ok(events.some((event) => event.type === "prompt_timeout"));
  const command = events.find(
    (event) => event.type === "command" && event.command === "prompt",
  );
  assert.equal(command?.timedOut, true);
  assert.equal(command?.exitCode, 1);
});

test("Story 9: cost_cap prompt_result followed by omp exit before session_settled records cap_hit and names the spend cap", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-cost-cap-exit.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "second"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "spend cap of USD 0.5 reached");
  assert.equal(
    error.fix,
    "raise --max-cost or launch.maxCostUsd, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "cost");
  assert.equal(context.spendUsd, null);
  assert.equal(context.status, "error");
  assert.deepEqual(context.error, {
    message: "spend limit reached",
    code: "cost_cap",
    retryable: false,
  });

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  assert.deepEqual(
    events.filter((event) => event.type === "spend").map((event) => event.spendUsd),
    [null],
  );
  const capHits = events.filter((event) => event.type === "cap_hit");
  assert.equal(capHits.length, 1);
  assert.equal(capHits[0]?.cap, "cost");
  assert.equal(capHits[0]?.spendUsd, null);
  const command = events.find(
    (event) => event.type === "command" && event.command === "prompt",
  );
  assert.equal(command?.status, "error");
  assert.equal(command?.exitCode, 1);

  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, false);
  assert.equal(summary.spendUsd, null);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.deepEqual(
    assertions.filter((assertion) => assertion.name === "cap: cost"),
    [{ name: "cap: cost", passed: false }],
  );
});

test("Story 9: cost_cap prompt_result takes precedence over a time cap_hit when omp exits", { timeout: 15000 }, async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--max-time", "1"],
    scenario: {
      version: "19.4.0",
      ready: {},
      maxTimeBehaviour: "exit",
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
              type: "prompt_result",
              id: "{{id}}",
              agentInvoked: true,
              status: "error",
              sessionSettled: false,
              error: {
                message: "spend limit reached",
                code: "cost_cap",
                retryable: false,
              },
            },
          },
        ],
      ],
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "second"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "spend cap of USD 0.5 reached");
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "cost");
  assert.equal(context.spendUsd, null);

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  assert.ok(
    events.some(
      (event) => event.type === "cap_hit" && event.cap === "time" && event.by === "omp",
    ),
    JSON.stringify(events.map((event) => [event.type, event.cap])),
  );
  const costHits = events.filter(
    (event) => event.type === "cap_hit" && event.cap === "cost",
  );
  assert.equal(costHits.length, 1);
  assert.equal(costHits[0]?.spendUsd, null);
});

test("Story 9: cost_cap prompt_result without session_settled times out naming the spend cap", { timeout: 20000 }, async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-cost-cap-no-settle.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "2", "--", "second"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "spend cap of USD 0.5 reached");
  assert.equal(
    error.fix,
    "raise --max-cost or launch.maxCostUsd, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "cost");
  assert.equal(context.spendUsd, 0.51);

  const eventsPath = join(runDir, "evidence", "events.jsonl");
  let events = readRecords(eventsPath);
  assert.deepEqual(
    events
      .filter((event) => event.type === "spend")
      .map((event) => event.spendUsd),
    [0.51],
  );
  const capHits = events.filter((event) => event.type === "cap_hit");
  assert.equal(capHits.length, 1);
  assert.equal(capHits[0]?.cap, "cost");
  assert.equal(capHits[0]?.spendUsd, 0.51);
  assert.ok(events.some((event) => event.type === "prompt_timeout"));

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.passed, false);
  assert.equal(summary.spendUsd, 0.51);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.ok(
    assertions.some(
      (assertion) => assertion.name === "cap: cost" && assertion.passed === false,
    ),
    JSON.stringify(assertions),
  );
});

test("Story 9: cost_cap prompt_result takes precedence over a time cap_hit when session_settled never comes", { timeout: 25000 }, async (t) => {
  const testEnv = ompEnv({ OMP_VERIFY_BACKSTOP_GRACE_SEC: "1" });
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-cost-cap-no-settle-ignore.json"),
    args: ["--max-time", "1"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "4", "--", "second"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 1, prompt.stdout + prompt.stderr);
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "spend cap of USD 0.5 reached");
  assert.equal(
    error.fix,
    "raise --max-cost or launch.maxCostUsd, then launch a new run",
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.cap, "cost");

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  assert.ok(
    events.some(
      (event) =>
        event.type === "cap_hit" && event.cap === "time" && event.by === "driver",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.type === "cap_hit" && event.cap === "cost",
    ),
  );
});

test("Story 9: settled prompt with agentInvoked false records spend from get_session_stats", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("caps-local-command.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "/help"],
    { cwd, env: testEnv.env },
  );
  assert.equal(prompt.code, 0, prompt.stdout + prompt.stderr);
  const data = parseJsonObject(prompt.stdout).data as Record<string, unknown>;
  assert.equal(data.agentInvoked, false);
  assert.equal(data.spendUsd, 0.07);

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const statsRequests = events.filter(
    (event) =>
      event.type === "rpc_in" &&
      typeof event.command === "object" &&
      event.command !== null &&
      (event.command as Record<string, unknown>).type === "get_session_stats",
  );
  assert.equal(statsRequests.length, 1);
  assert.deepEqual(
    events
      .filter((event) => event.type === "spend")
      .map((event) => event.spendUsd),
    [0.07],
  );

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = readJson(join(runDir, "evidence", "summary.json"));
  assert.equal(summary.spendUsd, 0.07);
});

test("Story 15: omp launch --help documents the default caps, spend overshoot, and backstop grace", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "launch", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  const options = data.options as Array<Record<string, unknown>>;
  const byName = new Map(options.map((option) => [option.name as string, option]));
  const maxCost = byName.get("--max-cost");
  const maxTime = byName.get("--max-time");
  assert.ok(maxCost, JSON.stringify(options));
  assert.ok(maxTime, JSON.stringify(options));
  const costText = maxCost.description as string;
  assert.ok(costText.includes("0.5"), costText);
  assert.ok(costText.includes("overshoot"), costText);
  const timeText = maxTime.description as string;
  assert.ok(timeText.includes("600"), timeText);
  assert.ok(timeText.includes("30"), timeText);
  assert.ok(timeText.includes("grace"), timeText);
});
