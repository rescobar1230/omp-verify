import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import {
  killRecorded,
  launchFake,
  makeTempGitRepo,
  ompEnv,
  writeConfig,
  type FakeOmpRecord,
} from "../helpers.ts";

const MODELS_HAIKU_PATH = fileURLToPath(
  new URL("../fakes/scenarios/models-haiku.json", import.meta.url),
);
const MODELS_NO_HAIKU_PATH = fileURLToPath(
  new URL("../fakes/scenarios/models-no-haiku.json", import.meta.url),
);

function readEvents(eventsPath: string): Array<Record<string, unknown>> {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function parseStdinCommand(record: FakeOmpRecord): Record<string, unknown> | null {
  if (record.event !== "stdin" || typeof record.line !== "string") {
    return null;
  }
  const parsed: unknown = JSON.parse(record.line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function makeCaller(testEnv: { home: string }): string {
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

test("Story 2: omp launch selects the default anthropic Haiku model at high thinking and records it", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = makeCaller(testEnv);
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_HAIKU_PATH,
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.command, "omp launch");

  const expectedModel = {
    provider: "anthropic",
    id: "claude-haiku-4-9",
    thinkingLevel: "high",
    source: "default",
  };
  const data = launch.body.data as Record<string, unknown>;
  assert.deepEqual(data.model, expectedModel);

  const modelCommands = launch.records
    .map(parseStdinCommand)
    .filter(
      (command): command is Record<string, unknown> =>
        command !== null &&
        (command.type === "get_available_models" || command.type === "set_model"),
    );
  assert.deepEqual(
    modelCommands.map((command) => command.type),
    ["get_available_models", "set_model"],
  );
  const setModel = modelCommands[1];
  assert.ok(setModel);
  assert.deepEqual(
    {
      provider: setModel.provider,
      modelId: setModel.modelId,
      thinkingLevel: setModel.thinkingLevel,
    },
    {
      provider: "anthropic",
      modelId: "claude-haiku-4-9",
      thinkingLevel: "high",
    },
  );

  const runDir = data.runDir as string;
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const ompState = state.omp as Record<string, unknown>;
  assert.deepEqual(ompState.model, expectedModel);

  const modelEvent = readEvents(join(runDir, "evidence", "events.jsonl")).find(
    (event) => event.type === "model_selected",
  );
  assert.ok(modelEvent, "missing model_selected event");
  assert.deepEqual(
    {
      provider: modelEvent.provider,
      id: modelEvent.id,
      thinkingLevel: modelEvent.thinkingLevel,
      source: modelEvent.source,
    },
    expectedModel,
  );

  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(summary.model, "anthropic/claude-haiku-4-9");
});

test("Story 2: no Haiku model exits 2 naming login and config, stops processes, and config launch.model launches", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const cwd = join(repo, "work");
  mkdirSync(cwd, { recursive: true });
  const configPath = writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
  });

  const failed = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_NO_HAIKU_PATH,
  });
  assert.equal(failed.result.code, 2, failed.result.stdout + failed.result.stderr);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.command, "omp launch");
  const error = failed.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const runIds = readdirSync(join(testEnv.home, "runs"));
  assert.equal(runIds.length, 1);
  const runId = runIds[0] as string;
  const message = error.message as string;
  assert.ok(message.includes(`omp-verify-${runId}`), message);
  assert.ok(message.includes("anthropic/claude-sonnet-4-5"), message);
  assert.ok(message.includes("deepseek/deepseek-v4-flash"), message);
  assert.equal(
    error.fix,
    `omp --profile omp-verify-${runId} login, or set launch.model in ${configPath}`,
  );
  const runDir = join(testEnv.home, "runs", runId);
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const pids = state.pids as Array<Record<string, unknown>>;
  assert.ok(pids.length >= 1);
  for (const entry of pids) {
    assert.equal(procIdentity(entry.pid as number).alive, false);
  }
  const ompStart = failed.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.ok(ompStart);
  assert.equal(procIdentity(ompStart.pid as number).alive, false);

  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { model: "deepseek/deepseek-v4-flash" },
  });
  const launched = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_NO_HAIKU_PATH,
  });
  assert.equal(
    launched.result.code,
    0,
    launched.result.stdout + launched.result.stderr,
  );
  const data = launched.body.data as Record<string, unknown>;
  assert.deepEqual(data.model, {
    provider: "deepseek",
    id: "deepseek-v4-flash",
    thinkingLevel: "high",
    source: "config",
  });
});

test("Story 2: --model and --thinking override config launch.model and launch.thinking", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const cwd = join(repo, "work");
  mkdirSync(cwd, { recursive: true });
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { model: "deepseek/deepseek-haiku-99", thinking: "low" },
  });
  const configured = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_HAIKU_PATH,
  });
  assert.equal(
    configured.result.code,
    0,
    configured.result.stdout + configured.result.stderr,
  );
  const configuredData = configured.body.data as Record<string, unknown>;
  assert.deepEqual(configuredData.model, {
    provider: "deepseek",
    id: "deepseek-haiku-99",
    thinkingLevel: "low",
    source: "config",
  });

  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { model: "anthropic/claude-sonnet-4-5", thinking: "low" },
  });
  const overridden = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_HAIKU_PATH,
    args: ["--model", "anthropic/claude-haiku-4-5", "--thinking", "medium"],
  });
  assert.equal(
    overridden.result.code,
    0,
    overridden.result.stdout + overridden.result.stderr,
  );
  const overriddenData = overridden.body.data as Record<string, unknown>;
  assert.deepEqual(overriddenData.model, {
    provider: "anthropic",
    id: "claude-haiku-4-5",
    thinkingLevel: "medium",
    source: "option",
  });
  const setModel = overridden.records
    .map(parseStdinCommand)
    .find((command) => command !== null && command.type === "set_model");
  assert.ok(setModel);
  assert.deepEqual(
    {
      provider: setModel.provider,
      modelId: setModel.modelId,
      thinkingLevel: setModel.thinkingLevel,
    },
    {
      provider: "anthropic",
      modelId: "claude-haiku-4-5",
      thinkingLevel: "medium",
    },
  );
});

test("Story 2: a not-listed override or refused set_model exits 2 and stops recorded processes", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = makeCaller(testEnv);
  const fix = "pick one of the listed models in --model or launch.model";

  const notListed = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: MODELS_HAIKU_PATH,
    args: ["--model", "anthropic/missing-haiku"],
  });
  assert.equal(
    notListed.result.code,
    2,
    notListed.result.stdout + notListed.result.stderr,
  );
  const notListedError = notListed.body.error as Record<string, unknown>;
  assert.equal(notListedError.code, "precondition");
  assert.equal(
    notListedError.message,
    "Model anthropic/missing-haiku is not listed by omp (listed: deepseek/deepseek-haiku-99, anthropic/claude-haiku-4-5, anthropic/claude-haiku-4-9, anthropic/claude-sonnet-4-5)",
  );
  assert.equal(notListedError.fix, fix);

  const refused = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      version: "19.4.0",
      ready: {},
      responses: {
        negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
        set_subagent_subscription: { success: true, data: null },
        get_available_models: {
          success: true,
          data: {
            models: [{ provider: "anthropic", id: "claude-haiku-4-5" }],
          },
        },
        set_model: {
          success: false,
          error: "Model not found: anthropic/claude-haiku-4-5",
        },
      },
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(
    refused.result.code,
    2,
    refused.result.stdout + refused.result.stderr,
  );
  const refusedError = refused.body.error as Record<string, unknown>;
  assert.equal(refusedError.code, "precondition");
  assert.equal(
    refusedError.message,
    "omp refused model anthropic/claude-haiku-4-5: Model not found: anthropic/claude-haiku-4-5",
  );
  assert.equal(refusedError.fix, fix);

  for (const launch of [notListed, refused]) {
    const runDir = join(testEnv.home, "runs");
    const runIds = readdirSync(runDir);
    for (const runId of runIds) {
      const state = JSON.parse(
        readFileSync(join(runDir, runId, "state.json"), "utf8"),
      ) as Record<string, unknown>;
      const pids = state.pids as Array<Record<string, unknown>>;
      for (const entry of pids) {
        assert.equal(procIdentity(entry.pid as number).alive, false);
      }
    }
    const ompStarts = launch.records.filter(
      (record) =>
        record.event === "start" &&
        Array.isArray(record.argv) &&
        record.argv.includes("--mode"),
    );
    assert.ok(ompStarts.length >= 1);
    for (const start of ompStarts) {
      assert.equal(procIdentity(start.pid as number).alive, false);
    }
  }
});
