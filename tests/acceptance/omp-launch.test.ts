import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostRequest } from "../../src/drivers/omp/host-client.ts";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import {
  BASIC_SCENARIO_PATH,
  FAKE_OMP_BIN,
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
  writeConfig,
  type CliResult,
} from "../helpers.ts";

const MAIN_PATH = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const TSX_LOADER = fileURLToPath(
  new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url),
);
const FAKE_OMP_SCRIPT = fileURLToPath(new URL("../fakes/fake-omp.ts", import.meta.url));

async function spawnMain(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<CliResult> {
  const { promise, resolve, reject } = Promise.withResolvers<CliResult>();
  const child = spawn(process.execPath, ["--import", TSX_LOADER, MAIN_PATH, ...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => resolve({ stdout, stderr, code }));
  return await promise;
}

function readEventsFile(eventsPath: string): Array<Record<string, unknown>> {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForFileRemoval(path: string): Promise<void> {
  if (!existsSync(path)) {
    return;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), (_event, filename) => {
    if (filename === basename(path) && !existsSync(path)) {
      watcher.close();
      resolve();
    }
  });
  if (!existsSync(path)) {
    watcher.close();
    resolve();
  }
  await promise;
}

test("Story 1: omp launch returns protocolVersion 2 with isolated omp argv and env; omp stop writes summary.json", async (t) => {
  const testEnv = ompEnv({
    OMP_PROFILE: "default",
    PI_PROFILE: "legacy-profile",
    PI_CODING_AGENT_DIR: "/nonexistent/pi-agent",
    OV_TEST_SECRET_TOKEN: "do-not-record",
  });
  t.after(() => killRecorded(testEnv.home));

  const home = testEnv.home.replace(/\/$/, "");
  const cwd = `${home}/caller`;
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(
    launch.result.code,
    0,
    `launch stdout: ${launch.result.stdout}\nlaunch stderr: ${launch.result.stderr}`,
  );
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.command, "omp launch");

  const data = launch.body.data as Record<string, unknown>;
  assert.equal(data.protocolVersion, 2);
  assert.deepEqual(Object.keys(data).sort(), [
    "caps",
    "evidenceDir",
    "extensions",
    "maxLogBytes",
    "model",
    "ompArgs",
    "ompVersion",
    "pids",
    "profile",
    "protocolVersion",
    "runDir",
    "runId",
    "scratchDir",
    "skills",
    "socket",
    "unexpected",
  ]);
  assert.equal(typeof data.runId, "string");
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  assert.equal(typeof runDir, "string");
  assert.equal(data.evidenceDir, join(runDir, "evidence"));
  assert.equal(data.scratchDir, join(runDir, "scratch"));
  assert.equal(data.profile, join(testEnv.profilesDir, `omp-verify-${runId}`));
  assert.equal(data.socket, join(runDir, "host.sock"));
  assert.equal(data.ompVersion, "19.4.0");
  assert.deepEqual(
    (data.pids as Array<Record<string, unknown>>).map((entry) =>
      Object.keys(entry).sort(),
    ),
    [
      ["pgid", "pid", "role"],
      ["pgid", "pid", "role"],
    ],
  );

  const rpcStart = launch.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.ok(rpcStart, `no RPC start record in ${JSON.stringify(launch.records)}`);
  assert.deepEqual(rpcStart.argv, [
    "--mode",
    "rpc",
    "--no-ui",
    "--profile",
    `omp-verify-${runId}`,
    "--no-extensions",
    "--no-rules",
    "--no-context-files",
    "--config",
    join(runDir, "omp-isolation.yml"),
    "--cwd",
    join(runDir, "scratch"),
    "--max-cost",
    "0.5",
    "--max-time",
    "600",
  ]);
  assert.equal(rpcStart.env?.OMP_PROFILE, `omp-verify-${runId}`);
  assert.equal("PI_PROFILE" in (rpcStart.env ?? {}), false);
  assert.equal("PI_CODING_AGENT_DIR" in (rpcStart.env ?? {}), false);
  const rawRecords = readFileSync(launch.recordPath, "utf8");
  assert.equal(rawRecords.includes("do-not-record"), false);
  const envKeys = rpcStart.envKeys as string[];
  assert.ok(envKeys.includes("OV_TEST_SECRET_TOKEN"));
  assert.equal("OV_TEST_SECRET_TOKEN" in (rpcStart.env ?? {}), false);
  assert.deepEqual([...envKeys].sort(), envKeys);

  const state = JSON.parse(
    readFileSync(join(runDir, "state.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(state.kind, "omp");
  assert.equal(
    state.profile,
    join(testEnv.profilesDir, `omp-verify-${runId}`),
  );
  const pids = state.pids as Array<Record<string, unknown>>;
  assert.deepEqual(
    pids.map((entry) => entry.role).sort(),
    ["host", "omp"],
  );
  for (const entry of pids) {
    assert.equal(entry.pgid, entry.pid);
    assert.equal(typeof entry.startTime, "string");
    assert.ok((entry.startTime as string).length > 0);
  }

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    stop.code,
    0,
    `stop stdout: ${stop.stdout}\nstop stderr: ${stop.stderr}`,
  );
  const stopBody = parseJsonObject(stop.stdout);
  assert.equal(stopBody.ok, true);
  assert.equal(stopBody.command, "omp stop");
  const stopData = stopBody.data as Record<string, unknown>;
  assert.equal(stopData.runId, runId);
  const ompExit = stopData.ompExit as Record<string, unknown>;
  assert.equal(ompExit.code, 0);
  assert.equal(ompExit.signal, null);

  const summary = stopData.summary as Record<string, unknown>;
  assert.equal(summary.driver, "omp");
  assert.equal(summary.ompVersion, "19.4.0");
  assert.equal(summary.model, "anthropic/claude-haiku-4-5");
  assert.equal(summary.spendUsd, null);
  assert.equal(summary.passed, true);
  assert.ok(Array.isArray(summary.commands));
  assert.ok(Array.isArray(summary.assertions));
  assert.equal(typeof summary.endedAt, "string");

  const onDisk = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual(onDisk, summary);
});

test("Story 1: omp launch writes omp-isolation.yml in the run dir before omp starts and passes it via --config", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runDir = data.runDir as string;
  const overlayPath = join(runDir, "omp-isolation.yml");
  assert.equal(
    readFileSync(overlayPath, "utf8"),
    "skills:\n  enableAgentsUser: false\n  enablePiUser: false\n",
  );
  assert.equal(existsSync(join(runDir, "scratch", "omp-isolation.yml")), false);
  const state = JSON.parse(
    readFileSync(join(runDir, "state.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual((state.omp as Record<string, unknown>).args, data.ompArgs);
  const rpcStart = launch.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.ok(rpcStart, `no RPC start record in ${JSON.stringify(launch.records)}`);
  const argv = rpcStart.argv as string[];
  const cwdIndex = argv.indexOf("--cwd");
  assert.deepEqual(argv.slice(cwdIndex - 4, cwdIndex + 2), [
    "--no-rules",
    "--no-context-files",
    "--config",
    overlayPath,
    "--cwd",
    join(runDir, "scratch"),
  ]);
});

test("Story 13: omp stop --dry-run lists recorded pids without contacting the host or signalling", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const eventsBefore = readFileSync(eventsPath, "utf8");

  const dry = await spawnCli(["omp", "stop", "--run", runId, "--dry-run"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  const body = parseJsonObject(dry.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp stop");
  const dryData = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(dryData).sort(), ["done", "runId", "wouldStop"]);
  assert.equal(dryData.runId, runId);
  assert.equal(dryData.done, false);
  const wouldStop = dryData.wouldStop as Array<Record<string, unknown>>;
  assert.deepEqual(
    wouldStop.map((entry) => entry.role).sort(),
    ["host", "omp"],
  );
  for (const entry of wouldStop) {
    assert.deepEqual(Object.keys(entry).sort(), ["alive", "pgid", "pid", "role"]);
    assert.equal(entry.alive, true);
    assert.equal(entry.pgid, entry.pid);
  }
  assert.equal(readFileSync(eventsPath, "utf8"), eventsBefore);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});

test("Story 1: omp self-exit records omp_exit and summary, removes host.sock, and later stop reports alreadyStopped", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  for (const { exitCode, passed } of [
    { exitCode: 5, passed: false },
    { exitCode: 0, passed: true },
  ]) {
    const launch = await launchFake({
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
          set_model: {
            success: true,
            data: {},
            then: [{ delayMs: 1000 }, { exit: exitCode }],
          },
        },
        onStdinClose: { exitCode: 0 },
      },
    });
    assert.equal(
      launch.result.code,
      0,
      `exit ${exitCode}: ${launch.result.stdout}${launch.result.stderr}`,
    );
    const data = launch.body.data as Record<string, unknown>;
    const runId = data.runId as string;
    const runDir = data.runDir as string;
    const socket = data.socket as string;
    const state = JSON.parse(
      readFileSync(join(runDir, "state.json"), "utf8"),
    ) as Record<string, unknown>;
    const pids = state.pids as Array<Record<string, unknown>>;
    const hostPid = pids.find((entry) => entry.role === "host")?.pid as number;
    await waitForFileRemoval(socket);

    const events = readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const exitEvent = events.find((event) => event.type === "omp_exit");
    assert.ok(exitEvent, `missing omp_exit: ${JSON.stringify(events)}`);
    assert.equal(exitEvent.code, exitCode);
    assert.equal(exitEvent.signal, null);
    assert.equal(typeof exitEvent.at, "string");
    const summary = JSON.parse(
      readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(summary.driver, "omp");
    assert.equal(summary.ompVersion, "19.4.0");
    assert.equal(summary.passed, passed);
    assert.equal(summary.endedAt, exitEvent.at);

    const stop = await spawnCli(["omp", "stop", "--run", runId], {
      cwd,
      env: testEnv.env,
    });
    assert.equal(stop.code, 0, stop.stdout + stop.stderr);
    const stopBody = parseJsonObject(stop.stdout);
    assert.equal(stopBody.ok, true);
    assert.equal(stopBody.command, "omp stop");
    const stopData = stopBody.data as Record<string, unknown>;
    assert.deepEqual(Object.keys(stopData).sort(), ["alreadyStopped", "runId", "summary"]);
    assert.equal(stopData.runId, runId);
    assert.equal(stopData.alreadyStopped, true);
    assert.deepEqual(stopData.summary, summary);
    assert.equal(procIdentity(hostPid).alive, false);

    const response = await hostRequest(socket, { op: "status" });
    assert.equal(response.ok, false);
    if (!response.ok) {
      assert.equal(response.code, "precondition");
      assert.ok(response.message.includes(String(exitCode)), response.message);
      assert.equal(response.fix, `omp-verify evidence --run ${runId}`);
    }
  }
});

test("Story 1: two omp launches run side by side; stopping one leaves the other answering", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const first = await launchFake({ cwd, env: testEnv.env });
  const second = await launchFake({ cwd, env: testEnv.env });
  assert.equal(first.result.code, 0, first.result.stdout + first.result.stderr);
  assert.equal(second.result.code, 0, second.result.stdout + second.result.stderr);
  const firstData = first.body.data as Record<string, unknown>;
  const secondData = second.body.data as Record<string, unknown>;
  const firstId = firstData.runId as string;
  const secondId = secondData.runId as string;
  assert.notEqual(firstId, secondId);
  assert.notEqual(firstData.profile, secondData.profile);
  assert.notEqual(firstData.socket, secondData.socket);
  assert.equal(firstData.profile, join(testEnv.profilesDir, `omp-verify-${firstId}`));
  assert.equal(secondData.profile, join(testEnv.profilesDir, `omp-verify-${secondId}`));
  assert.equal(
    existsSync(join(testEnv.profilesDir, `omp-verify-${firstId}`, "agent")),
    true,
  );
  assert.equal(
    existsSync(join(testEnv.profilesDir, `omp-verify-${secondId}`, "agent")),
    true,
  );

  const firstState = JSON.parse(
    readFileSync(join(firstData.runDir as string, "state.json"), "utf8"),
  ) as Record<string, unknown>;
  const secondState = JSON.parse(
    readFileSync(join(secondData.runDir as string, "state.json"), "utf8"),
  ) as Record<string, unknown>;
  const firstPgids = new Set(
    (firstState.pids as Array<Record<string, unknown>>).map((entry) => entry.pgid),
  );
  const secondPgids = new Set(
    (secondState.pids as Array<Record<string, unknown>>).map((entry) => entry.pgid),
  );
  for (const pgid of secondPgids) {
    assert.equal(firstPgids.has(pgid), false);
  }

  const stopFirst = await spawnCli(["omp", "stop", "--run", firstId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stopFirst.code, 0, stopFirst.stdout + stopFirst.stderr);

  const status = await hostRequest(secondData.socket as string, { op: "status" });
  assert.equal(status.ok, true);
  if (status.ok) {
    const statusData = status.data as Record<string, unknown>;
    assert.equal(statusData.ready, true);
    assert.equal(statusData.state, "ready");
  }
  const stopSecond = await spawnCli(["omp", "stop", "--run", secondId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stopSecond.code, 0, stopSecond.stdout + stopSecond.stderr);
});

test("Story 1: events.jsonl logs rpc_out and rpc_in with seq from 1, reassembles chunks once, and logs malformed frames", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const chunkedFrame = {
    type: "message_update",
    payload: { text: "a chunked frame whose payload spans several transport chunks" },
  };
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      version: "19.4.0",
      ready: {},
      startup: [
        { raw: "not json" },
        {
          raw: JSON.stringify({
            type: "rpc_chunk",
            chunkId: "bad",
            index: 0,
            count: 1,
            byteLength: 999,
            data: "e30=",
          }),
        },
        { chunked: chunkedFrame, chunkBytes: 40 },
      ],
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
      },
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  assert.ok(events.length >= 6);
  events.forEach((event, index) => {
    assert.equal(event.seq, index + 1);
    assert.equal(typeof event.at, "string");
    assert.equal(typeof event.type, "string");
  });
  assert.equal(events[0].type, "rpc_out");
  const firstFrame = events[0].frame as Record<string, unknown>;
  assert.equal(firstFrame.type, "ready");

  const rpcOut = events
    .filter((event) => event.type === "rpc_out")
    .map((event) => event.frame as Record<string, unknown>);
  const logical = rpcOut.filter((frame) => frame.type === "message_update");
  assert.equal(logical.length, 1);
  assert.deepEqual(logical[0], chunkedFrame);
  assert.equal(rpcOut.some((frame) => frame.type === "rpc_chunk"), false);

  const commands = events
    .filter((event) => event.type === "rpc_in")
    .map((event) => event.command as Record<string, unknown>);
  const negotiate = commands.find((command) => command.type === "negotiate_protocol");
  assert.ok(negotiate);
  assert.equal(negotiate.protocolVersion, 2);
  const subscription = commands.find(
    (command) => command.type === "set_subagent_subscription",
  );
  assert.ok(subscription);
  assert.equal(subscription.level, "events");

  const responses = rpcOut.filter((frame) => frame.type === "response");
  assert.ok(
    responses.some(
      (frame) =>
        frame.command === "set_subagent_subscription" && frame.success === true,
    ),
  );

  const malformed = events.filter((event) => event.type === "malformed_frame");
  const badJson = malformed.find((event) => event.raw === "not json");
  assert.ok(badJson);
  assert.equal(typeof badJson.reason, "string");
  const badChunk = malformed.find(
    (event) =>
      typeof event.raw === "string" && (event.raw as string).includes('"rpc_chunk"'),
  );
  assert.ok(badChunk);
  assert.ok((badChunk.reason as string).includes("byteLength"));
});

test("Story 1: run host serves status, rpc, waitFrame, and record over host.sock", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const socket = data.socket as string;

  const status = await hostRequest(socket, { op: "status" });
  assert.equal(status.ok, true);
  if (status.ok) {
    const statusData = status.data as Record<string, unknown>;
    assert.equal(statusData.state, "ready");
    assert.equal(statusData.ready, true);
    assert.equal(typeof statusData.ompPid, "number");
  }

  const rpc = await hostRequest(socket, {
    op: "rpc",
    command: { id: "req_test", type: "get_state" },
    timeoutMs: 2000,
  });
  assert.equal(rpc.ok, true);
  const rpcFrame = rpc.ok ? (rpc.data as Record<string, unknown>) : {};
  assert.equal(rpcFrame.type, "response");
  assert.equal(rpcFrame.command, "get_state");
  assert.equal(rpcFrame.success, true);
  assert.equal(rpcFrame.id, "req_test");

  const waited = await hostRequest(socket, {
    op: "waitFrame",
    match: { type: "response", id: "req_test" },
    afterSeq: 0,
    timeoutMs: 2000,
  });
  assert.equal(waited.ok, true);
  if (waited.ok) {
    const waitedData = waited.data as Record<string, unknown>;
    assert.equal(typeof waitedData.seq, "number");
    const frame = waitedData.frame as Record<string, unknown>;
    assert.equal(frame.id, "req_test");
  }
  const timedOut = await hostRequest(socket, {
    op: "waitFrame",
    match: { type: "never_emitted" },
    afterSeq: 0,
    timeoutMs: 50,
  });
  assert.equal(timedOut.ok, true);
  if (timedOut.ok) {
    assert.deepEqual(timedOut.data, { timedOut: true });
  }

  const recorded = await hostRequest(socket, {
    op: "record",
    event: { type: "assertion", name: "host-record", passed: true, detail: "ok" },
  });
  assert.equal(recorded.ok, true);
  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  const assertionEvent = events.find(
    (event) => event.type === "assertion" && event.name === "host-record",
  );
  assert.ok(assertionEvent);
  assert.equal(typeof assertionEvent.at, "string");
  assert.equal(typeof assertionEvent.seq, "number");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const stopData = parseJsonObject(stop.stdout).data as Record<string, unknown>;
  const summary = stopData.summary as Record<string, unknown>;
  assert.deepEqual(summary.assertions, [
    { name: "host-record", passed: true, detail: "ok" },
  ]);
  assert.equal(summary.passed, true);
});

test("Story 1: omp exiting before ready names the exit code and last 20 stderr lines", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const stderrLines = Array.from({ length: 25 }, (_, index) => `err line ${index + 1}`);

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      ready: false,
      exitCode: 3,
      stderr: stderrLines,
    },
    args: ["--startup-timeout", "5"],
  });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  assert.equal(launch.body.command, "omp launch");
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const message = error.message as string;
  assert.ok(message.includes("code 3"), message);
  assert.ok(message.includes("err line 25"), message);
  assert.ok(message.includes("err line 6"), message);
  assert.ok(!message.includes("err line 5"), message);
  assert.equal(error.fix, "omp-verify doctor");
});

test("Story 1: startup timeout records startup_timeout and kills recorded process groups", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: { readyDelayMs: 60000 },
    args: ["--startup-timeout", "1"],
  });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("did not become ready"));
  assert.equal(error.fix, "omp-verify doctor");

  const runsDir = join(testEnv.home, "runs");
  const ids = readdirSync(runsDir);
  assert.equal(ids.length, 1);
  const runDir = join(runsDir, ids[0] as string);
  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  const timeoutEvent = events.find((event) => event.type === "startup_timeout");
  assert.ok(timeoutEvent, `missing startup_timeout: ${JSON.stringify(events)}`);
  assert.equal(typeof timeoutEvent.at, "string");
  assert.equal(typeof timeoutEvent.seq, "number");
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const pids = state.pids as Array<Record<string, unknown>>;
  assert.ok(pids.length >= 1);
  for (const entry of pids) {
    assert.equal(procIdentity(entry.pid as number).alive, false);
  }
  const rpcStart = launch.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.ok(rpcStart);
  assert.equal(procIdentity(rpcStart.pid as number).alive, false);
});

test("Story 1: failed negotiate_protocol or set_subagent_subscription makes launch exit 2 naming the command and error", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const cases = [
    {
      command: "negotiate_protocol",
      errorText: "negotiation rejected",
      responses: {
        negotiate_protocol: { success: false, error: "negotiation rejected" },
      },
    },
    {
      command: "set_subagent_subscription",
      errorText: "subscription rejected",
      responses: {
        negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
        set_subagent_subscription: { success: false, error: "subscription rejected" },
      },
    },
  ];
  for (const entry of cases) {
    const launch = await launchFake({
      cwd,
      env: testEnv.env,
      scenario: {
        ready: {},
        responses: entry.responses,
        onStdinClose: { exitCode: 0 },
      },
    });
    assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
    assert.equal(launch.body.ok, false);
    const error = launch.body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    const message = error.message as string;
    assert.ok(message.includes(entry.command), message);
    assert.ok(message.includes(entry.errorText), message);
    assert.equal(error.fix, "omp-verify doctor");
  }
});

test("Story 1: omp --version failure exits 2 precondition naming the binary before creating a run", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: { versionExitCode: 2 },
  });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  assert.equal(launch.body.command, "omp launch");
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes(FAKE_OMP_BIN), error.message as string);
  assert.equal(error.fix, "omp-verify doctor");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 1: omp --version exceeding the 10 s deadline exits 2 precondition naming the binary", { timeout: 20000 }, async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: { versionDelayMs: 20000 },
  });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes(FAKE_OMP_BIN), error.message as string);
  assert.ok((error.message as string).includes("timed out"), error.message as string);
  assert.equal(error.fix, "omp-verify doctor");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 14: omp launch reports a missing omp binary with the searched path and install fix", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const missing = join(dirname(testEnv.home), "no-such-omp");
  const flagResult = await spawnCli(["omp", "launch", "--omp-bin", missing], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(flagResult.code, 2, flagResult.stdout + flagResult.stderr);
  const flagBody = parseJsonObject(flagResult.stdout);
  assert.equal(flagBody.ok, false);
  const flagError = flagBody.error as Record<string, unknown>;
  assert.equal(flagError.code, "precondition");
  assert.ok((flagError.message as string).includes(missing), flagError.message as string);
  assert.equal(flagError.fix, "pass --omp-bin <path> or install omp");

  const envResult = await spawnCli(["omp", "launch"], {
    cwd,
    env: { ...testEnv.env, OMP_VERIFY_OMP_BIN: missing },
  });
  assert.equal(envResult.code, 2, envResult.stdout + envResult.stderr);
  const envBody = parseJsonObject(envResult.stdout);
  const envError = envBody.error as Record<string, unknown>;
  assert.equal(envError.code, "precondition");
  assert.ok((envError.message as string).includes(missing), envError.message as string);
  assert.equal(envError.fix, "pass --omp-bin <path> or install omp");

  const emptyBin = join(dirname(testEnv.home), "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const pathResult = await spawnMain(["omp", "launch"], {
    cwd,
    env: { ...testEnv.env, PATH: emptyBin },
  });
  assert.equal(pathResult.code, 2, pathResult.stdout + pathResult.stderr);
  const pathBody = parseJsonObject(pathResult.stdout);
  const pathError = pathBody.error as Record<string, unknown>;
  assert.equal(pathError.code, "precondition");
  assert.ok(
    (pathError.message as string).includes(join(emptyBin, "omp")),
    pathError.message as string,
  );
  assert.equal(pathError.fix, "pass --omp-bin <path> or install omp");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 1: omp binary resolution falls back to OMP_VERIFY_OMP_BIN and omp on PATH", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const envLaunch = await spawnCli(["omp", "launch"], {
    cwd,
    env: {
      ...testEnv.env,
      OMP_VERIFY_OMP_BIN: FAKE_OMP_BIN,
      FAKE_OMP_SCENARIO: BASIC_SCENARIO_PATH,
    },
  });
  assert.equal(envLaunch.code, 0, envLaunch.stdout + envLaunch.stderr);
  const envData = parseJsonObject(envLaunch.stdout).data as Record<string, unknown>;
  const envStop = await spawnCli(["omp", "stop", "--run", envData.runId as string], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(envStop.code, 0, envStop.stdout + envStop.stderr);

  const pathBin = join(dirname(testEnv.home), "path-bin");
  mkdirSync(pathBin, { recursive: true });
  const ompPath = join(pathBin, "omp");
  writeFileSync(
    ompPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(TSX_LOADER)} ${JSON.stringify(FAKE_OMP_SCRIPT)} "$@"\n`,
    { mode: 0o755 },
  );
  const pathLaunch = await spawnMain(["omp", "launch"], {
    cwd,
    env: {
      ...testEnv.env,
      PATH: pathBin,
      FAKE_OMP_SCENARIO: BASIC_SCENARIO_PATH,
    },
  });
  assert.equal(pathLaunch.code, 0, pathLaunch.stdout + pathLaunch.stderr);
  const pathData = parseJsonObject(pathLaunch.stdout).data as Record<string, unknown>;
  const pathStop = await spawnCli(["omp", "stop", "--run", pathData.runId as string], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(pathStop.code, 0, pathStop.stdout + pathStop.stderr);
});

test("Story 14: an over-long socket path is refused before anything starts", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const longHome = join(dirname(testEnv.home), "h".repeat(120));
  const result = await spawnCli(["omp", "launch", "--omp-bin", FAKE_OMP_BIN], {
    cwd,
    env: { ...testEnv.env, OMP_VERIFY_HOME: longHome },
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes(longHome), error.message as string);
  assert.ok((error.message as string).includes("host.sock"), error.message as string);
  assert.equal(error.fix, "set OMP_VERIFY_HOME to a shorter directory");
  assert.equal(existsSync(join(longHome, "runs")), false);
});

test("Story 1: omp stop --timeout signals the process group and exits 1 check_failed with data in error.context", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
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
      },
      onStdinClose: { ignore: true },
      ignoreSigterm: true,
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const runId = (launch.body.data as Record<string, unknown>).runId as string;
  const startedAt = Date.now();
  const stop = await spawnCli(["omp", "stop", "--run", runId, "--timeout", "1"], {
    cwd,
    env: testEnv.env,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(stop.code, 1, stop.stdout + stop.stderr);
  const body = parseJsonObject(stop.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp stop");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const context = error.context as Record<string, unknown>;
  assert.equal(context.runId, runId);
  assert.deepEqual(Object.keys(context).sort(), ["ompExit", "runId", "summary"]);
  const ompExit = context.ompExit as Record<string, unknown>;
  assert.equal(ompExit.code, null);
  assert.equal(ompExit.signal, "SIGKILL");
  const summary = context.summary as Record<string, unknown>;
  assert.equal(summary.driver, "omp");
  assert.equal(summary.passed, false);
  assert.ok(elapsed >= 2500, `expected SIGTERM grace before SIGKILL, elapsed ${elapsed}ms`);
});

test("Story 1: omp stop --run rejects cli runs and invalid run ids with usage", async () => {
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
  const cliResult = await spawnCli(["omp", "stop", "--run", cliRunId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(cliResult.code, 2, cliResult.stdout + cliResult.stderr);
  const cliBody = parseJsonObject(cliResult.stdout);
  assert.equal(cliBody.ok, false);
  const cliError = cliBody.error as Record<string, unknown>;
  assert.equal(cliError.code, "usage");
  assert.ok((cliError.message as string).includes('"cli"'), cliError.message as string);

  const invalidResult = await spawnCli(["omp", "stop", "--run", "../escape"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(invalidResult.code, 2, invalidResult.stdout + invalidResult.stderr);
  const invalidBody = parseJsonObject(invalidResult.stdout);
  const invalidError = invalidBody.error as Record<string, unknown>;
  assert.equal(invalidError.code, "usage");
  assert.ok(
    (invalidError.message as string).includes("../escape"),
    invalidError.message as string,
  );
});

test("Story 15: omp --help lists launch and stop; each command help lists options with defaults and an example", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const groupResult = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(groupResult.code, 0, groupResult.stdout + groupResult.stderr);
  const groupBody = parseJsonObject(groupResult.stdout);
  assert.equal(groupBody.command, "help");
  const groupData = groupBody.data as Record<string, unknown>;
  const subcommands = groupData.subcommands as Array<Record<string, unknown>>;
  const subcommandNames = subcommands.map((entry) => entry.name);
  assert.ok(subcommandNames.includes("launch"));
  assert.ok(subcommandNames.includes("stop"));
  assert.deepEqual(subcommandNames, [...subcommandNames].sort());
  assert.deepEqual(Object.keys(groupData).sort(), [
    "examples",
    "options",
    "subcommands",
    "summary",
    "usage",
  ]);

  for (const command of ["launch", "stop"]) {
    const result = await spawnCli(["omp", command, "--help"], {
      cwd,
      env: testEnv.env,
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(data.usage, `omp-verify omp ${command} [options]`);
    assert.equal(typeof data.summary, "string");
    const options = data.options as Array<Record<string, unknown>>;
    for (const option of options) {
      assert.equal(typeof option.name, "string");
      assert.ok((option.name as string).startsWith("--"));
      assert.ok(Object.hasOwn(option, "default"));
      assert.equal(typeof option.description, "string");
      assert.ok((option.description as string).length > 0);
    }
    const names = options.map((option) => option.name);
    if (command === "launch") {
      for (const name of ["--omp-bin", "--max-cost", "--max-time", "--startup-timeout"]) {
        assert.ok(names.includes(name), `missing ${name}`);
      }
      const summary = data.summary as string;
      assert.ok(
        summary.includes("{provider, id, thinkingLevel, source}"),
        `launch --help summary must name data.model fields: ${summary}`,
      );
      const startup = options.find((option) => option.name === "--startup-timeout");
      assert.equal(startup?.default, 30);
    } else {
      for (const name of ["--run", "--timeout", "--dry-run"]) {
        assert.ok(names.includes(name), `missing ${name}`);
      }
      const timeout = options.find((option) => option.name === "--timeout");
      assert.equal(timeout?.default, 10);
    }
    const examples = data.examples as string[];
    assert.ok(examples.length >= 1);
    assert.ok(examples.every((example) => example.startsWith(`omp-verify omp ${command}`)));
  }
});

test("Story 23: a mismatched config pin stops omp launch before any run directory is created", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  writeConfig(cwd, { driver: { name: "omp-verify", version: "9.9.9" } });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.equal(error.message, "config pins 9.9.9, driver is 0.1.0");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(launch.records, []);
});

test("Story 1: launch.maxCostUsd and launch.maxTimeSec from repo config set omp arguments unless options override", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { maxCostUsd: 1.25, maxTimeSec: 120 },
  });
  const configured = await launchFake({ cwd, env: testEnv.env });
  assert.equal(configured.result.code, 0, configured.result.stdout + configured.result.stderr);
  const configuredData = configured.body.data as Record<string, unknown>;
  const configuredArgs = configuredData.ompArgs as string[];
  assert.equal(configuredArgs[configuredArgs.indexOf("--max-cost") + 1], "1.25");
  assert.equal(configuredArgs[configuredArgs.indexOf("--max-time") + 1], "120");
  const startConfigured = configured.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.deepEqual(startConfigured?.argv, configuredArgs);
  const stopConfigured = await spawnCli(
    ["omp", "stop", "--run", configuredData.runId as string],
    { cwd, env: testEnv.env },
  );
  assert.equal(stopConfigured.code, 0, stopConfigured.stdout + stopConfigured.stderr);

  const overridden = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--max-cost", "0.25", "--max-time", "90"],
  });
  assert.equal(overridden.result.code, 0, overridden.result.stdout + overridden.result.stderr);
  const overriddenData = overridden.body.data as Record<string, unknown>;
  const overriddenArgs = overriddenData.ompArgs as string[];
  assert.equal(overriddenArgs[overriddenArgs.indexOf("--max-cost") + 1], "0.25");
  assert.equal(overriddenArgs[overriddenArgs.indexOf("--max-time") + 1], "90");
  const stopOverridden = await spawnCli(
    ["omp", "stop", "--run", overriddenData.runId as string],
    { cwd, env: testEnv.env },
  );
  assert.equal(stopOverridden.code, 0, stopOverridden.stdout + stopOverridden.stderr);
});
