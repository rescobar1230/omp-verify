import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostRequest } from "../../src/drivers/omp/host-client.ts";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import {
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
  withTempDir,
} from "../helpers.ts";

interface RecordedPid {
  pid: number;
  pgid: number;
  role: string;
  startTime?: string;
}

function readState(runDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<string, unknown>;
}

function writeState(runDir: string, state: Record<string, unknown>): void {
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state, null, 2));
}

function pidsOf(runDir: string): RecordedPid[] {
  return readState(runDir).pids as RecordedPid[];
}

async function waitUntil(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

test("Story 12: cleanup refuses a recorded tmux socket other than omp-verify-<runId> and removes nothing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const state = readState(runDir);
  const pids = pidsOf(runDir);
  writeState(runDir, { ...state, tmux: { socket: "default", window: "main" } });

  const result = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false, result.stdout);
  const error = body.error as { code: string; message: string; fix: string };
  assert.equal(error.code, "precondition");
  assert.ok(error.message.includes("default"), error.message);
  assert.ok(existsSync(data.scratchDir as string), "scratch must still exist");
  assert.ok(existsSync(data.profile as string), "profile must still exist");
  for (const entry of pids) {
    assert.equal(procIdentity(entry.pid).alive, true, `pid ${entry.pid} must be alive`);
  }
  assert.equal(readState(runDir).cleanedAt, undefined);
});

test("Story 13: cleanup --dry-run on a live omp run lists pids with identity match and removes nothing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const pids = pidsOf(runDir);
  const ownSocket = `omp-verify-${runId}`;
  writeState(runDir, {
    ...readState(runDir),
    tmux: { socket: ownSocket, window: "main" },
  });
  const eventsBefore = readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8");

  const result = await spawnCli(["cleanup", "--run", runId, "--dry-run"], {
    cwd,
    env: testEnv.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const dry = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(dry).sort(), [
    "done",
    "evidenceDir",
    "plan",
    "runId",
    "wouldKillTmux",
    "wouldStop",
  ]);
  assert.equal(dry.runId, runId);
  assert.equal(dry.done, false);
  assert.equal(dry.evidenceDir, data.evidenceDir);
  assert.deepEqual(dry.wouldKillTmux, [ownSocket]);
  const wouldStop = dry.wouldStop as Array<Record<string, unknown>>;
  assert.deepEqual(
    wouldStop.map((entry) => entry.role),
    ["host", "omp"],
  );
  for (const entry of wouldStop) {
    assert.deepEqual(Object.keys(entry).sort(), ["alive", "identity", "pid", "role"]);
    assert.equal(entry.alive, true);
    assert.equal(entry.identity, "match");
    const recorded = pids.find((pid) => pid.pid === entry.pid);
    assert.ok(recorded, `unexpected pid ${String(entry.pid)}`);
    assert.equal(recorded.role, entry.role);
  }
  const plan = dry.plan as {
    kill: Array<{ pid: number; role: string; startTime: string }>;
    tmux: Array<{ socket: string; window: string }>;
  };
  assert.deepEqual(
    plan.kill.map((entry) => entry.role),
    ["host", "omp"],
  );
  for (const entry of plan.kill) {
    assert.equal(typeof entry.startTime, "string");
  }
  assert.deepEqual(plan.tmux, [{ socket: ownSocket, window: "main" }]);

  for (const entry of pids) {
    assert.equal(procIdentity(entry.pid).alive, true, `pid ${entry.pid} must stay alive`);
  }
  assert.ok(existsSync(data.scratchDir as string), "scratch must still exist");
  assert.equal(readState(runDir).cleanedAt, undefined);
  assert.equal(
    readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8"),
    eventsBefore,
  );
});

test("Story 12: cleanup --help states only recorded processes and the run's own tmux server are stopped", async () => {
  await withTempDir(async (dir) => {
    const result = await spawnCli(["cleanup", "--help"], { cwd: dir });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as unknown as {
      options: { name: string; description: string }[];
    };
    const dryRun = data.options.find((option) => option.name === "--dry-run");
    assert.ok(dryRun, "cleanup --help lists --dry-run");
    assert.match(dryRun.description, /recorded processes/);
    assert.match(dryRun.description, /run's own tmux server/);
    assert.match(dryRun.description, /plan only/);
    assert.match(dryRun.description, /removes nothing/);
  });
});

test("Story 12: cleanup stops only the target omp run; another run and an unrelated sleep stay alive", async (t) => {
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
  const runId = firstData.runId as string;
  const runDir = firstData.runDir as string;
  const firstPids = pidsOf(runDir);
  const firstHost = firstPids.find((entry) => entry.role === "host");
  const firstOmp = firstPids.find((entry) => entry.role === "omp");
  assert.ok(firstHost !== undefined && firstOmp !== undefined, "first run pids recorded");
  const secondPids = pidsOf(secondData.runDir as string);
  const sleepChild = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  sleepChild.unref();
  const sleepPid = sleepChild.pid;
  assert.ok(sleepPid !== undefined, "spawned sleep must have a pid");
  t.after(() => {
    try {
      process.kill(-sleepPid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  await waitUntil(() => procIdentity(sleepPid).alive, "sleep");

  const result = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), [
    "done",
    "evidenceDir",
    "plan",
    "runId",
    "skipped",
    "stopped",
  ]);
  assert.equal(data.runId, runId);
  assert.equal(data.done, true);
  const stopped = data.stopped as Array<Record<string, unknown>>;
  const hostStopped = stopped.find((entry) => entry.role === "host");
  assert.ok(hostStopped, "host must be stopped");
  assert.equal(hostStopped.pid, firstHost.pid);
  assert.equal(hostStopped.signal, "SIGTERM");
  const skipped = data.skipped as Array<Record<string, unknown>>;
  for (const entry of [...stopped, ...skipped]) {
    assert.ok(
      firstPids.some((pid) => pid.pid === entry.pid),
      `unexpected recorded pid ${String(entry.pid)}`,
    );
  }
  const ompStopped = stopped.some((entry) => entry.pid === firstOmp.pid);
  const ompGone = skipped.some(
    (entry) => entry.pid === firstOmp.pid && entry.reason === "gone",
  );
  assert.ok(ompStopped || ompGone, "omp must be stopped or reported gone");
  const plan = data.plan as { kill: Array<{ role: string; startTime: string }> };
  assert.deepEqual(
    plan.kill.map((entry) => entry.role),
    ["host", "omp"],
  );
  assert.equal(typeof plan.kill[0]?.startTime, "string");

  for (const entry of firstPids) {
    assert.equal(procIdentity(entry.pid).alive, false, `pid ${entry.pid} must be gone`);
  }
  assert.equal(existsSync(firstData.scratchDir as string), false, "scratch must be removed");
  assert.equal(existsSync(firstData.profile as string), false, "profile must be removed");
  assert.ok(
    existsSync(join(firstData.evidenceDir as string, "events.jsonl")),
    "events must be kept",
  );
  assert.equal(typeof readState(runDir).cleanedAt, "string");

  const status = await hostRequest(secondData.socket as string, { op: "status" });
  assert.equal(status.ok, true, "other run's host must still answer");
  if (status.ok) {
    assert.equal((status.data as Record<string, unknown>).ready, true);
  }
  for (const entry of secondPids) {
    assert.equal(procIdentity(entry.pid).alive, true, `other pid ${entry.pid} must be alive`);
  }
  assert.ok(existsSync(secondData.scratchDir as string), "other run's scratch must stay");
  assert.ok(existsSync(secondData.profile as string), "other run's profile must stay");
  assert.equal(procIdentity(sleepPid).alive, true, "unrelated sleep must stay alive");
});

test("Story 12: cleanup SIGKILLs a recorded omp group that ignores SIGTERM within 8 s", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const scenarioPath = fileURLToPath(
    new URL("../fakes/scenarios/ignore-sigterm.json", import.meta.url),
  );
  const launch = await launchFake({ cwd, env: testEnv.env, scenario: scenarioPath });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const pids = pidsOf(runDir);
  const hostPid = pids.find((entry) => entry.role === "host")?.pid;
  const ompPid = pids.find((entry) => entry.role === "omp")?.pid;
  assert.ok(hostPid !== undefined && ompPid !== undefined, "host and omp pids recorded");

  process.kill(hostPid, "SIGKILL");
  await waitUntil(() => !procIdentity(hostPid).alive, "host death");

  const startedAt = Date.now();
  const result = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(elapsedMs < 8000, `cleanup took ${elapsedMs}ms`);
  const bodyData = parseJsonObject(result.stdout).data as Record<string, unknown>;
  const stopped = bodyData.stopped as Array<Record<string, unknown>> | undefined;
  assert.ok(Array.isArray(stopped), "stopped list must be present");
  const ompStopped = stopped.find((entry) => entry.role === "omp");
  assert.ok(ompStopped, "omp must be listed as stopped");
  assert.equal(ompStopped.signal, "SIGKILL");
  const skipped = bodyData.skipped as Array<Record<string, unknown>> | undefined;
  assert.ok(Array.isArray(skipped), "skipped list must be present");
  assert.ok(
    skipped.some(
      (entry) => entry.role === "host" && entry.pid === hostPid && entry.reason === "gone",
    ),
    `host must be skipped gone: ${JSON.stringify(skipped)}`,
  );
  assert.equal(procIdentity(ompPid).alive, false, "omp must be dead");
});

test("Story 12: cleanup skips a reused pid without signalling it", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const state = readState(runDir);
  const pids = pidsOf(runDir);
  const hostPid = pids.find((entry) => entry.role === "host")?.pid;
  const ompEntry = pids.find((entry) => entry.role === "omp");
  assert.ok(hostPid !== undefined && ompEntry !== undefined, "host and omp pids recorded");

  const sleepChild = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  sleepChild.unref();
  const sleepPid = sleepChild.pid;
  assert.ok(sleepPid !== undefined, "spawned sleep must have a pid");
  t.after(() => {
    try {
      process.kill(-sleepPid, "SIGKILL");
    } catch {
      // Already gone.
    }
    try {
      process.kill(-ompEntry.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  await waitUntil(() => procIdentity(sleepPid).alive, "sleep");
  writeState(runDir, {
    ...state,
    pids: (state.pids as RecordedPid[]).map((entry) =>
      entry.role === "omp" ? { ...entry, pid: sleepPid, pgid: sleepPid } : entry,
    ),
  });

  const result = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const bodyData = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(bodyData.stopped, [
    { pid: hostPid, role: "host", signal: "SIGTERM" },
  ]);
  assert.deepEqual(bodyData.skipped, [
    { pid: sleepPid, role: "omp", reason: "reused" },
  ]);
  assert.equal(procIdentity(sleepPid).alive, true, "reused pid must stay alive");
  assert.equal(typeof readState(runDir).cleanedAt, "string");
});

test("Story 12: partial cleanup failure keeps D20 and a repeat cleanup finishes", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const scratchDir = data.scratchDir as string;
  const profileDir = data.profile as string;
  const blocked = join(scratchDir, "blocked");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "child.txt"), "locked\n");
  chmodSync(blocked, 0o500);

  try {
    const first = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

    assert.equal(first.code, 1, first.stdout + first.stderr);
    const body = parseJsonObject(first.stdout);
    assert.equal(body.ok, false, first.stdout);
    const error = body.error as {
      code: string;
      message: string;
      fix: string;
      context?: Record<string, unknown>;
    };
    assert.equal(error.code, "check_failed");
    const context = error.context as Record<string, unknown>;
    assert.deepEqual(Object.keys(context).sort(), [
      "done",
      "evidenceDir",
      "failures",
      "plan",
      "runId",
    ]);
    assert.equal(context.done, true);
    assert.equal(context.runId, runId);
    assert.equal(context.evidenceDir, data.evidenceDir);
    const failures = context.failures as Array<{ target: string; error: string }>;
    assert.ok(failures.length >= 1);
    assert.ok(failures.some((failure) => failure.target.includes(scratchDir)));
    assert.equal(existsSync(profileDir), false, "profile is still removed");
    assert.equal(readState(runDir).cleanedAt, undefined);

    chmodSync(blocked, 0o700);
    rmSync(blocked, { recursive: true, force: true });

    const second = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

    assert.equal(second.code, 0, second.stdout + second.stderr);
    const secondData = parseJsonObject(second.stdout).data as Record<string, unknown>;
    assert.equal(secondData.done, true);
    assert.deepEqual(secondData.stopped, []);
    const skipped = secondData.skipped as Array<Record<string, unknown>>;
    assert.deepEqual(
      skipped.map((entry) => [entry.role, entry.reason]),
      [
        ["host", "gone"],
        ["omp", "gone"],
      ],
    );
    assert.equal(existsSync(scratchDir), false, "scratch is removed on retry");
    assert.equal(typeof readState(runDir).cleanedAt, "string");
  } finally {
    try {
      chmodSync(blocked, 0o700);
    } catch {
      // Directory already removed.
    }
  }
});

test("Story 11: cleanup of a live omp run appends a cleanup event and rebuilds summary", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const evidenceDir = data.evidenceDir as string;
  const hostPid = pidsOf(runDir).find((entry) => entry.role === "host")?.pid;
  assert.ok(hostPid !== undefined, "host pid recorded");
  process.kill(hostPid, "SIGKILL");
  await waitUntil(() => !procIdentity(hostPid).alive, "host death");

  const cleanup = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  const cleanupData = parseJsonObject(cleanup.stdout).data as Record<string, unknown>;
  const events = readFileSync(join(evidenceDir, "events.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const cleanupEvent = events[events.length - 1];
  assert.ok(cleanupEvent, "events.jsonl must contain events");
  assert.equal(cleanupEvent.type, "cleanup");
  assert.deepEqual(cleanupEvent.stopped, cleanupData.stopped);
  assert.deepEqual(cleanupEvent.skipped, cleanupData.skipped);
  assert.equal(typeof cleanupEvent.at, "string");
  const assertionEvent = events[events.length - 2];
  assert.ok(assertionEvent, "assertion event must precede cleanup");
  assert.equal(assertionEvent.type, "assertion");
  assert.equal(assertionEvent.name, "stopped by cleanup");
  assert.equal(assertionEvent.passed, false);
  assert.equal(cleanupEvent.seq, (assertionEvent.seq as number) + 1);

  const summary = JSON.parse(
    readFileSync(join(evidenceDir, "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(summary.driver, "omp");
  assert.equal(summary.endedAt, cleanupEvent.at);
  assert.equal(summary.passed, false);
  const assertions = summary.assertions as Array<Record<string, unknown>>;
  assert.ok(
    assertions.some(
      (assertion) => assertion.name === "stopped by cleanup" && assertion.passed === false,
    ),
    `summary must list stopped by cleanup: ${JSON.stringify(assertions)}`,
  );
  assert.equal(typeof readState(runDir).cleanedAt, "string");

  const evidence = await spawnCli(["evidence", "--run", runId], { cwd, env: testEnv.env });
  assert.equal(evidence.code, 0, evidence.stdout + evidence.stderr);
  const evidenceData = parseJsonObject(evidence.stdout).data as {
    summary: Record<string, unknown>;
    files: string[];
    cleaned: boolean;
  };
  assert.equal(evidenceData.cleaned, true);
  assert.deepEqual(evidenceData.summary, summary);
  assert.ok(evidenceData.files.includes("events.jsonl"));
  assert.ok(evidenceData.files.includes("summary.json"));

  const list = await spawnCli(["evidence", "--list"], { cwd, env: testEnv.env });
  assert.equal(list.code, 0, list.stdout + list.stderr);
  const listData = parseJsonObject(list.stdout).data as {
    runs: Array<Record<string, unknown>>;
  };
  const listed = listData.runs.find((run) => run.runId === runId);
  assert.ok(listed, "evidence --list lists the cleaned run");
  assert.equal(listed.cleaned, true);
  assert.equal(listed.passed, false);
});

test("Story 11: cleanup writes evidence when the recorded host pid is a live stranger in its own group", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const evidenceDir = data.evidenceDir as string;
  const state = readState(runDir);
  const pids = pidsOf(runDir);
  const hostEntry = pids.find((entry) => entry.role === "host");
  assert.ok(hostEntry !== undefined, "host pid recorded");
  process.kill(hostEntry.pid, "SIGKILL");
  await waitUntil(() => !procIdentity(hostEntry.pid).alive, "host death");
  const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  stranger.unref();
  const strangerPid = stranger.pid;
  assert.ok(strangerPid !== undefined, "spawned sleep must have a pid");
  t.after(() => {
    try {
      process.kill(-strangerPid, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  await waitUntil(() => procIdentity(strangerPid).alive, "stranger sleep");
  const strangerIdentity = procIdentity(strangerPid);
  assert.ok(strangerIdentity.alive, "stranger must be alive");
  assert.notEqual(hostEntry.startTime, strangerIdentity.startTime, "different startTime");
  writeState(runDir, {
    ...state,
    pids: (state.pids as RecordedPid[]).map((entry) =>
      entry.role === "host" ? { ...entry, pid: strangerPid, pgid: strangerPid } : entry,
    ),
  });

  const cleanup = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  const cleanupData = parseJsonObject(cleanup.stdout).data as Record<string, unknown>;
  const stopped = cleanupData.stopped as Array<Record<string, unknown>>;
  assert.equal(
    stopped.some((entry) => entry.role === "host"),
    false,
    `host stranger must not be stopped: ${JSON.stringify(stopped)}`,
  );
  const skipped = cleanupData.skipped as Array<Record<string, unknown>>;
  assert.ok(
    skipped.some(
      (entry) =>
        entry.pid === strangerPid && entry.role === "host" && entry.reason === "reused",
    ),
    `host stranger must be skipped reused: ${JSON.stringify(skipped)}`,
  );
  assert.equal(procIdentity(strangerPid).alive, true, "stranger must stay alive");
  assert.equal(typeof readState(runDir).cleanedAt, "string");

  const events = readFileSync(join(evidenceDir, "events.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const cleanupEvent = events[events.length - 1];
  assert.ok(cleanupEvent, "events.jsonl must contain events");
  assert.equal(cleanupEvent.type, "cleanup");
  const assertionEvent = events[events.length - 2];
  assert.ok(assertionEvent, "assertion event must precede cleanup");
  assert.equal(assertionEvent.type, "assertion");
  assert.equal(assertionEvent.name, "stopped by cleanup");
  assert.equal(assertionEvent.passed, false);
  const summary = JSON.parse(
    readFileSync(join(evidenceDir, "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(summary.endedAt, cleanupEvent.at);
  assert.equal(summary.passed, false);
});

test("Story 11: cleanup on an already-cleaned omp run is a no-op success with an empty plan", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const first = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const cleanedAt = readState(runDir).cleanedAt;
  assert.equal(typeof cleanedAt, "string");
  const eventsPath = join(data.evidenceDir as string, "events.jsonl");
  const summaryPath = join(data.evidenceDir as string, "summary.json");
  const eventsBefore = readFileSync(eventsPath, "utf8");
  const summaryBefore = readFileSync(summaryPath, "utf8");

  const second = await spawnCli(["cleanup", "--run", runId], { cwd, env: testEnv.env });

  assert.equal(second.code, 0, second.stdout + second.stderr);
  const secondData = parseJsonObject(second.stdout).data as Record<string, unknown>;
  assert.equal(secondData.done, true);
  assert.deepEqual(secondData.plan, { kill: [], tmux: [], remove: [] });
  assert.deepEqual(secondData.stopped, []);
  assert.deepEqual(secondData.skipped, []);
  assert.equal(readState(runDir).cleanedAt, cleanedAt);
  assert.equal(readFileSync(eventsPath, "utf8"), eventsBefore);
  assert.equal(readFileSync(summaryPath, "utf8"), summaryBefore);
});
