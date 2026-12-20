import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import { makeFixtureRepo, type FixtureKind } from "../fixtures/repos.ts";
import {
  FAKE_OMP_BIN,
  killRecorded,
  ompEnv,
  parseJsonObject,
  spawnCli,
  type OmpTestEnv,
} from "../helpers.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));

interface FixtureInit {
  repo: string;
  configPath: string;
  skillDir: string;
  featuresDir: string;
}

async function initFixture(kind: FixtureKind, testEnv: OmpTestEnv): Promise<FixtureInit> {
  const repo = makeFixtureRepo(kind, join(dirname(testEnv.home), "repo"));
  const init = await spawnCli(["init"], { cwd: repo, env: testEnv.env });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const skillDir = join(repo, ".omp", "skills", "verify");
  return {
    repo,
    configPath: join(skillDir, "config.json"),
    skillDir,
    featuresDir: join(skillDir, "features"),
  };
}

function fakeEnv(
  testEnv: OmpTestEnv,
  scenario: string | Record<string, unknown>,
  recordName = "fake-omp-record.jsonl",
): { env: NodeJS.ProcessEnv; recordPath: string } {
  const base = dirname(testEnv.home);
  const recordPath = join(base, recordName);
  let scenarioFile: string;
  if (typeof scenario === "string") {
    scenarioFile = join(SCENARIOS_DIR, scenario);
  } else {
    scenarioFile = join(base, "inline-scenario.json");
    writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2));
  }
  return {
    env: {
      ...testEnv.env,
      FAKE_OMP_SCENARIO: scenarioFile,
      FAKE_OMP_RECORD: recordPath,
    },
    recordPath,
  };
}

interface RunStateRecord {
  runId: string;
  scratchDir: string;
  evidenceDir: string;
  pids: Array<{ pid: number; pgid: number; role: string }>;
  proofId?: string;
  cleanedAt?: string;
}

function readRuns(home: string): RunStateRecord[] {
  const runsDir = join(home, "runs");
  if (!existsSync(runsDir)) {
    return [];
  }
  return readdirSync(runsDir)
    .sort()
    .filter((name) => existsSync(join(runsDir, name, "state.json")))
    .map(
      (name) =>
        JSON.parse(readFileSync(join(runsDir, name, "state.json"), "utf8")) as RunStateRecord,
    );
}

function assertNoRecordedPidAlive(home: string): void {
  for (const state of readRuns(home)) {
    for (const entry of state.pids) {
      assert.equal(
        procIdentity(entry.pid).alive,
        false,
        `recorded ${entry.role} pid ${entry.pid} of run ${state.runId} must be dead`,
      );
    }
  }
}

function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const full = join(current, name);
      const stat = statSync(full);
      entries[rel] = `${stat.mtimeMs}:${stat.size}`;
      if (stat.isDirectory()) {
        walk(full, rel);
      }
    }
  };
  walk(root, "");
  return entries;
}

function writeHangFeature(
  repo: string,
  featuresDir: string,
  pidFile: string,
  stopFile: string,
): void {
  writeFileSync(
    join(repo, "hang.js"),
    [
      'const fs = require("node:fs");',
      "const pidFile = process.argv[2];",
      "const stopFile = process.argv[3];",
      "fs.writeFileSync(pidFile, String(process.pid));",
      "setInterval(() => {",
      "  if (fs.existsSync(stopFile)) process.exit(0);",
      "}, 50);",
      "",
    ].join("\n"),
  );
  const lines = [
    "# x",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- x",
    "",
    "## How to get to it (user POV)",
    "",
    "Run x.",
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    "- Step 1: Run the hanging command",
    `  - Command: \`omp-verify cli run -- node <repo>/hang.js ${pidFile} ${stopFile}\``,
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));
}

async function stopHang(pidFile: string, stopFile: string): Promise<void> {
  writeFileSync(stopFile, "");
  if (!existsSync(pidFile)) {
    return;
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

async function waitForRunCount(runsDir: string, expected: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const count = existsSync(runsDir)
      ? readdirSync(runsDir).filter((name) => existsSync(join(runsDir, name, "state.json")))
          .length
      : 0;
    if (count >= expected) {
      return;
    }
    await nextTurn();
  }
  assert.fail(`timed out waiting for ${expected} runs in ${runsDir}`);
}

async function waitForRecordedPids(runsDir: string, runIds: string[]): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const ready = runIds.every((runId) => {
      const statePath = join(runsDir, runId, "state.json");
      if (!existsSync(statePath)) {
        return false;
      }
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { pids?: unknown };
      return Array.isArray(parsed.pids) && parsed.pids.length > 0;
    });
    if (ready) {
      return;
    }
    await nextTurn();
  }
  assert.fail(`timed out waiting for recorded pids in ${runsDir}`);
}

test("Story 17: proof run on omp-extension drives the seeded feature, cleans up, and records proven", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("omp-extension", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const result = await spawnCli(["proof", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "proof run");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.feature, "shout");
  assert.equal(data.surface, "omp-extension");
  assert.equal(data.configPath, configPath);
  assert.equal(data.dryRun, undefined);

  const runIds = data.runIds as string[];
  assert.equal(runIds.length, 1);
  const runId = runIds[0];
  assert.equal(typeof runId, "string");

  const phases = data.phases as Array<Record<string, unknown>>;
  assert.deepEqual(
    phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  for (const phase of phases) {
    assert.equal(phase.ok, true, JSON.stringify(phase));
    assert.equal(phase.exitCode, 0, JSON.stringify(phase));
    assert.equal(phase.timedOut, false, JSON.stringify(phase));
    assert.equal(typeof phase.durationMs, "number", JSON.stringify(phase));
    assert.ok((phase.durationMs as number) >= 0, JSON.stringify(phase));
    const argv = phase.argv as string[];
    assert.equal(argv[0], "omp-verify");
    assert.deepEqual(argv.slice(1, 3), ["--config", configPath]);
    const envelope = phase.envelope as Record<string, unknown>;
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    assert.equal(typeof envelope.command, "string");
  }
  assert.deepEqual(phases[0]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "omp",
    "launch",
    "--omp-bin",
    FAKE_OMP_BIN,
  ]);
  assert.deepEqual(phases[1]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "doctor",
    "--run",
    runId,
    "--omp-bin",
    FAKE_OMP_BIN,
  ]);
  assert.deepEqual(phases[2]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "omp",
    "prompt",
    "--run",
    runId,
    "--",
    "Use the shout tool once with a minimal valid input, then reply done.",
  ]);
  assert.deepEqual(phases[3]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "omp",
    "tools",
    "--run",
    runId,
    "--expect-called",
    "shout",
    "--expect-no-error",
  ]);
  assert.deepEqual(phases[4]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "omp",
    "stop",
    "--run",
    runId,
  ]);
  assert.deepEqual(phases[5]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "cleanup",
    "--run",
    runId,
  ]);
  assert.deepEqual(phases[6]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "evidence",
    "--run",
    runId,
  ]);

  const proven = data.proven as Record<string, unknown>;
  assert.equal(proven.runId, runId);
  assert.deepEqual(proven.runIds, [runId]);
  assert.equal(proven.feature, "shout");
  assert.equal(proven.driverVersion, "0.1.0");
  assert.equal(typeof proven.at, "string");
  assert.ok(!Number.isNaN(Date.parse(proven.at as string)));

  const configText = readFileSync(configPath, "utf8");
  const config = JSON.parse(configText) as Record<string, unknown>;
  assert.deepEqual(Object.keys(config), ["driver", "surface", "launch", "proven"]);
  assert.deepEqual(config.proven, proven);
  assert.equal(configText, `${JSON.stringify(config, null, 2)}\n`);
  const before = JSON.parse(beforeConfig) as Record<string, unknown>;
  assert.deepEqual(config.driver, before.driver);
  assert.deepEqual(config.surface, before.surface);
  assert.deepEqual(config.launch, before.launch);

  const evidence = data.evidence as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  const entry = evidence[0];
  assert.equal(entry?.runId, runId);
  assert.equal(entry?.cleaned, true);
  const files = entry?.files as string[];
  assert.ok(files.includes("events.jsonl"), JSON.stringify(files));
  assert.ok(files.includes("summary.json"), JSON.stringify(files));
  const evidenceDir = entry?.evidenceDir as string;
  assert.equal(typeof evidenceDir, "string");
  assert.ok(existsSync(join(evidenceDir, "events.jsonl")));
  assert.ok(existsSync(join(evidenceDir, "summary.json")));

  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 1);
  const state = runs[0];
  assert.equal(state?.runId, runId);
  assert.equal(typeof state?.cleanedAt, "string");
  assert.equal(existsSync(state?.scratchDir as string), false, "scratch dir removed");
  assert.notEqual((state?.scratchDir as string).length, 0);
  assert.ok(existsSync(state?.evidenceDir as string), "evidence dir kept");
  assertNoRecordedPidAlive(testEnv.home);
  assert.ok(existsSync(fake.recordPath), "fake omp received the scenario env");
  assert.ok(readFileSync(fake.recordPath, "utf8").trim().length > 0);
});

test("Story 17: proof run failure at drive still stops, cleans up, and keeps evidence", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("omp-extension", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");
  const fake = fakeEnv(testEnv, "proof-tool-missing.json");

  const result = await spawnCli(["proof", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "proof run");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.match(
    error.message as string,
    /^Proof failed at drive: Step 2: Assert the shout tool was called without error/,
  );
  const context = error.context as Record<string, unknown>;
  assert.equal(context.proven, null);
  assert.equal(context.feature, "shout");
  assert.equal(context.surface, "omp-extension");
  assert.equal(context.configPath, configPath);
  const runIds = context.runIds as string[];
  assert.equal(runIds.length, 1);
  const runId = runIds[0];
  assert.equal(error.fix, `omp-verify evidence --run ${runId}`);

  const phases = context.phases as Array<Record<string, unknown>>;
  assert.deepEqual(
    phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  assert.deepEqual(
    phases.map((phase) => phase.ok),
    [true, true, true, false, true, true, true],
  );
  assert.equal(phases[3]?.exitCode, 1);

  const evidence = context.evidence as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]?.runId, runId);
  assert.equal(evidence[0]?.cleaned, true);
  const files = evidence[0]?.files as string[];
  assert.ok(files.includes("events.jsonl"), JSON.stringify(files));
  assert.ok(files.includes("summary.json"), JSON.stringify(files));

  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.runId, runId);
  assert.equal(typeof runs[0]?.cleanedAt, "string");
  assert.equal(existsSync(runs[0]?.scratchDir as string), false);
  assert.ok(existsSync(runs[0]?.evidenceDir as string));
  assertNoRecordedPidAlive(testEnv.home);
});

test("Story 17: proof run on node-cli proves both cli runs, cleans both, and records every run id", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("node-cli", testEnv);

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "proof run");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.feature, "x");
  assert.equal(data.surface, "node-cli");
  assert.equal(data.configPath, configPath);

  const runIds = data.runIds as string[];
  assert.equal(runIds.length, 2);
  assert.notEqual(runIds[0], runIds[1]);
  const [firstRunId, secondRunId] = runIds;
  assert.equal(typeof firstRunId, "string");
  assert.equal(typeof secondRunId, "string");

  const phases = data.phases as Array<Record<string, unknown>>;
  assert.deepEqual(
    phases.map((phase) => phase.phase),
    ["doctor", "drive", "drive", "cleanup", "cleanup", "evidence", "evidence"],
  );
  assert.ok(phases.every((phase) => phase.ok === true && phase.exitCode === 0));
  for (const phase of phases) {
    const argv = phase.argv as string[];
    assert.equal(argv[0], "omp-verify");
    assert.deepEqual(argv.slice(1, 3), ["--config", configPath]);
    assert.ok(argv.every((arg) => !arg.includes("<repo>")), JSON.stringify(argv));
    assert.ok(argv.every((arg) => !arg.includes("<run-id>")), JSON.stringify(argv));
    assert.equal(argv.includes("--omp-bin"), false, JSON.stringify(argv));
  }
  assert.deepEqual(phases[0]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "node",
    `${repo}/bin/x.js`,
    "--help",
  ]);
  assert.deepEqual(phases[1]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "node",
    `${repo}/bin/x.js`,
    "--help",
  ]);
  assert.deepEqual(phases[2]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "evidence",
    "--run",
    secondRunId,
  ]);
  assert.deepEqual(phases[3]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "cleanup",
    "--run",
    firstRunId,
  ]);
  assert.deepEqual(phases[4]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "cleanup",
    "--run",
    secondRunId,
  ]);
  assert.deepEqual(phases[5]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "evidence",
    "--run",
    firstRunId,
  ]);
  assert.deepEqual(phases[6]?.argv, [
    "omp-verify",
    "--config",
    configPath,
    "evidence",
    "--run",
    secondRunId,
  ]);

  const proven = data.proven as Record<string, unknown>;
  assert.equal(proven.runId, firstRunId);
  assert.deepEqual(proven.runIds, [firstRunId, secondRunId]);
  assert.equal(proven.feature, "x");
  assert.equal(proven.driverVersion, "0.1.0");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(config.proven, proven);

  const evidence = data.evidence as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 2);
  assert.deepEqual(
    evidence.map((entry) => entry.runId),
    [firstRunId, secondRunId],
  );
  for (const entry of evidence) {
    assert.equal(entry.cleaned, true);
    const files = entry.files as string[];
    assert.ok(files.includes("events.jsonl"), JSON.stringify(files));
    assert.ok(files.includes("summary.json"), JSON.stringify(files));
  }

  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 2);
  assert.deepEqual(
    runs.map((state) => state.runId).sort(),
    [firstRunId, secondRunId].sort(),
  );
  for (const state of runs) {
    assert.equal(typeof state.cleanedAt, "string");
    assert.equal(existsSync(state.scratchDir), false);
    assert.ok(existsSync(state.evidenceDir));
  }
});

test("Story 17: proof run on omp-skill copies the skill and proves the read expectation", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("omp-skill", testEnv);
  const fake = fakeEnv(testEnv, "proof-skill-read.json");

  const result = await spawnCli(["proof", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  assert.equal(data.feature, "hello-skill");
  assert.equal(data.surface, "omp-skill");
  const phases = data.phases as Array<Record<string, unknown>>;
  assert.deepEqual(
    phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  assert.ok(phases.every((phase) => phase.ok === true && phase.exitCode === 0));
  const proven = data.proven as Record<string, unknown>;
  assert.equal(proven.feature, "hello-skill");
  assert.equal(proven.driverVersion, "0.1.0");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(config.proven, proven);
  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 1);
  assert.equal(typeof runs[0]?.cleanedAt, "string");
  assert.equal(existsSync(runs[0]?.scratchDir as string), false);
  assertNoRecordedPidAlive(testEnv.home);
});

test("Story 17: proof run --step-timeout 2 kills a hanging drive phase, then stops and cleans the run", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("omp-extension", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");
  const baseScenario = JSON.parse(
    readFileSync(join(SCENARIOS_DIR, "prompt-timeout.json"), "utf8"),
  ) as Record<string, unknown>;
  const baseResponses = baseScenario.responses as Record<string, unknown>;
  const scenario = {
    ...baseScenario,
    responses: {
      ...baseResponses,
      get_state: {
        success: true,
        data: {
          isSettled: false,
          isStreaming: false,
          hasPendingAsyncWork: false,
          model: { provider: "anthropic", id: "claude-haiku-4-5" },
          thinkingLevel: "high",
          sessionId: "sess-proof",
        },
      },
    },
  };
  const fake = fakeEnv(testEnv, scenario);

  const result = await spawnCli(
    ["proof", "run", "--omp-bin", FAKE_OMP_BIN, "--step-timeout", "2"],
    { cwd: repo, env: fake.env },
  );

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.match(error.message as string, /^Proof failed at drive: Step 1: Call the shout tool once/);
  const context = error.context as Record<string, unknown>;
  assert.equal(context.proven, null);
  const runIds = context.runIds as string[];
  assert.equal(runIds.length, 1);
  const runId = runIds[0];
  assert.equal(error.fix, `omp-verify evidence --run ${runId}`);

  const phases = context.phases as Array<Record<string, unknown>>;
  assert.deepEqual(
    phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "stop", "cleanup", "evidence"],
  );
  assert.deepEqual(
    phases.map((phase) => phase.ok),
    [true, true, false, true, true, true],
  );
  assert.equal(phases[2]?.timedOut, true, JSON.stringify(phases[2]));
  assert.equal(phases[2]?.exitCode, null, JSON.stringify(phases[2]));
  assert.equal(phases[2]?.envelope, null, JSON.stringify(phases[2]));

  const evidence = context.evidence as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]?.runId, runId);
  assert.equal(evidence[0]?.cleaned, true);
  assert.ok((evidence[0]?.files as string[]).includes("events.jsonl"));
  assert.ok((evidence[0]?.files as string[]).includes("summary.json"));

  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.runId, runId);
  assert.equal(typeof runs[0]?.cleanedAt, "string");
  assert.equal(existsSync(runs[0]?.scratchDir as string), false);
  assert.ok(existsSync(runs[0]?.evidenceDir as string));
  assertNoRecordedPidAlive(testEnv.home);
});

test("Story 17: proof run refuses a lifecycle step before starting any run", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");
  const lines = [
    "# x",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- x",
    "",
    "## How to get to it (user POV)",
    "",
    "Run x.",
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    "- Step 1: Clean up early",
    "  - Command: `omp-verify cleanup --run <run-id>`",
    "  - Result: exit 0",
    "- Step 2: Check evidence",
    "  - Command: `omp-verify evidence --run <run-id>`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));
  const stepLine = lines.indexOf("- Step 1: Clean up early") + 1;

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "proof run");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes(`x.md:${stepLine}`), error.message as string);
  assert.equal(
    error.fix,
    "remove the lifecycle step; proof run launches, stops and cleans up itself",
  );
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  assert.equal(readRuns(testEnv.home).length, 0);
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 13: proof run --dry-run prints the plan and starts or writes nothing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("node-cli", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");
  const beforeTree = snapshotTree(repo);

  const result = await spawnCli(["proof", "run", "--dry-run"], {
    cwd: repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "proof run");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["dryRun", "feature", "plan", "surface"]);
  assert.equal(data.dryRun, true);
  assert.equal(data.feature, "x");
  assert.equal(data.surface, "node-cli");

  const plan = data.plan as Array<{ phase: string; argv: string[] }>;
  assert.deepEqual(
    plan.map((entry) => entry.phase),
    ["doctor", "drive", "drive", "cleanup", "evidence"],
  );
  const doctorArgv = [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "node",
    `${repo}/bin/x.js`,
    "--help",
  ];
  assert.deepEqual(plan[0]?.argv, doctorArgv);
  assert.deepEqual(plan[1]?.argv, doctorArgv);
  assert.deepEqual(plan[2]?.argv, ["omp-verify", "evidence", "--run", "<run-id>"]);
  assert.deepEqual(plan[3]?.argv, ["omp-verify", "cleanup", "--run", "<run-id>"]);
  assert.deepEqual(plan[4]?.argv, ["omp-verify", "evidence", "--run", "<run-id>"]);
  for (const entry of plan) {
    assert.equal(entry.argv[0], "omp-verify");
    assert.equal(entry.argv.includes("--config"), false);
    assert.ok(entry.argv.every((arg) => !arg.includes("<repo>")), JSON.stringify(entry.argv));
  }

  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 15: proof run --help lists every option and the proof summary", async () => {
  const testEnv = ompEnv();
  const cwd = dirname(testEnv.home);
  const result = await spawnCli(["proof", "run", "--help"], { cwd, env: testEnv.env });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify proof run [options]");
  assert.equal(
    data.summary,
    "Prove a repo's verify skill end to end: launch, doctor, drive one feature, stop, cleanup, and confirm evidence survived; record proven in config.json",
  );
  assert.deepEqual(data.subcommands, []);
  const options = data.options as Array<Record<string, unknown>>;
  const names = options.map((option) => option.name);
  for (const expected of [
    "--config",
    "--help",
    "--feature",
    "--omp-bin",
    "--step-timeout",
    "--dry-run",
  ]) {
    assert.ok(names.includes(expected), `missing ${expected} in ${JSON.stringify(names)}`);
  }
  const feature = options.find((option) => option.name === "--feature");
  assert.equal(feature?.type, "string");
  assert.equal(feature?.default, null);
  const stepTimeout = options.find((option) => option.name === "--step-timeout");
  assert.equal(stepTimeout?.type, "number");
  assert.equal(stepTimeout?.default, 900);
  const dryRun = options.find((option) => option.name === "--dry-run");
  assert.equal(dryRun?.type, "boolean");
  assert.equal(dryRun?.default, false);
  assert.ok((data.examples as string[]).some((example) => example.startsWith("omp-verify proof run")));

  const group = await spawnCli(["proof", "--help"], { cwd, env: testEnv.env });
  assert.equal(group.code, 0, group.stdout + group.stderr);
  const groupData = parseJsonObject(group.stdout).data as Record<string, unknown>;
  const subcommands = groupData.subcommands as Array<Record<string, unknown>>;
  assert.deepEqual(
    subcommands.map((entry) => entry.name),
    ["run"],
  );
});

test("Story 14: proof run with no config exits 2 naming the init fix", async () => {
  const testEnv = ompEnv();
  const repo = makeFixtureRepo("node-cli", join(dirname(testEnv.home), "repo"));
  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "proof run");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.match(error.message as string, /No verify skill found/);
  assert.equal(error.fix, "omp-verify init");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 17: proof run with an unsupported surface exits 2 naming the value", async () => {
  const testEnv = ompEnv();
  const { repo, configPath } = await initFixture("node-cli", testEnv);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.surface = "bogus";
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("bogus"), error.message as string);
  assert.equal(
    error.fix,
    `set surface in ${configPath} or rerun omp-verify init --force`,
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 17: proof run fails before any run when the feature map check fails", async () => {
  const testEnv = ompEnv();
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  const featurePath = join(featuresDir, "x.md");
  const original = readFileSync(featurePath, "utf8");
  writeFileSync(featurePath, original.replace("## Gotchas", "## Wrong heading"));
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.fix, "omp-verify map check");
  const context = error.context as Record<string, unknown>;
  const mapCheck = context.mapCheck as {
    ok: boolean;
    features: Array<{ problems: Array<{ rule: string }> }>;
  };
  assert.equal(mapCheck.ok, false);
  assert.ok(
    mapCheck.features.some((feature) =>
      feature.problems.some((problem) => problem.rule === "h2-sections"),
    ),
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 14: proof run rejects an unknown --feature and a non-positive --step-timeout", async () => {
  const testEnv = ompEnv();
  const { repo } = await initFixture("node-cli", testEnv);

  const unknown = await spawnCli(["proof", "run", "--feature", "nope"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr);
  const unknownBody = parseJsonObject(unknown.stdout);
  assert.equal(unknownBody.ok, false);
  const unknownError = unknownBody.error as Record<string, unknown>;
  assert.equal(unknownError.code, "usage");
  assert.ok((unknownError.message as string).includes("nope"));
  assert.ok((unknownError.message as string).includes("x"));
  assert.equal(unknownError.fix, "omp-verify proof run --feature x");

  const timeout = await spawnCli(["proof", "run", "--step-timeout", "0"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(timeout.code, 2, timeout.stdout + timeout.stderr);
  const timeoutBody = parseJsonObject(timeout.stdout);
  assert.equal(timeoutBody.ok, false);
  const timeoutError = timeoutBody.error as Record<string, unknown>;
  assert.equal(timeoutError.code, "usage");
  assert.ok((timeoutError.message as string).includes("--step-timeout"));
  assert.equal(timeoutError.fix, "omp-verify proof run --help");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 23: proof run refuses a mismatched config pin before starting any run", async () => {
  const testEnv = ompEnv();
  const { repo, configPath } = await initFixture("node-cli", testEnv);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    driver: { name: string; version: string };
  };
  config.driver.version = "0.0.0";
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.equal(error.message, "config pins 0.0.0, driver is 0.1.0");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 17: a failed proof leaves an earlier proven record byte-for-byte unchanged", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath } = await initFixture("omp-extension", testEnv);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const earlier = {
    runId: "ov-old",
    runIds: ["ov-old"],
    feature: "old",
    at: "2026-01-01T00:00:00.000Z",
    driverVersion: "0.1.0",
  };
  config.proven = earlier;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const beforeConfig = readFileSync(configPath, "utf8");
  const fake = fakeEnv(testEnv, "proof-tool-missing.json");

  const result = await spawnCli(["proof", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const context = error.context as Record<string, unknown>;
  assert.equal(context.proven, null);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(after.proven, earlier);
});

test("Story 17: proof run refuses to write proven when config.json changes during the proof", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  writeFileSync(
    join(repo, "mutate.js"),
    [
      'const fs = require("node:fs");',
      "const target = process.argv[2];",
      'const parsed = JSON.parse(fs.readFileSync(target, "utf8"));',
      "parsed.changedDuringProof = true;",
      'fs.writeFileSync(target, JSON.stringify(parsed, null, 2) + "\\n");',
      "",
    ].join("\n"),
  );
  const lines = [
    "# x",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- x",
    "",
    "## How to get to it (user POV)",
    "",
    "Run x.",
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    "- Step 1: Mutate config",
    "  - Command: `omp-verify cli run -- node <repo>/mutate.js <repo>/.omp/skills/verify/config.json`",
    "  - Result: exit 0",
    "- Step 2: Check evidence",
    "  - Command: `omp-verify evidence --run <run-id>`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.match(error.message as string, /changed during the proof run/);
  assert.equal(error.fix, "rerun omp-verify proof run");
  const after = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  assert.equal(after.changedDuringProof, true);
  assert.equal("proven" in after && after.proven === null, true);
  const runs = readRuns(testEnv.home);
  assert.ok(runs.length >= 2);
  for (const state of runs) {
    assert.equal(typeof state.cleanedAt, "string");
    assert.equal(existsSync(state.scratchDir), false);
  }
});

test("Story 17: a missing evidence item fails the evidence phase naming the run and item", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  writeFileSync(
    join(repo, "wipe.js"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const runsDir = path.join(${JSON.stringify(testEnv.home)}, "runs");`,
      'for (const name of fs.readdirSync(runsDir)) {',
      "  const summary = path.join(runsDir, name, 'evidence', 'summary.json');",
      "  if (fs.existsSync(summary)) {",
      "    fs.rmSync(summary);",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const lines = [
    "# x",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- x",
    "",
    "## How to get to it (user POV)",
    "",
    "Run x.",
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    "- Step 1: Run x help",
    "  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help`",
    "  - Result: exit 0",
    "- Step 2: Wipe earlier summaries",
    "  - Command: `omp-verify cli run -- node <repo>/wipe.js`",
    "  - Result: exit 0",
    "- Step 3: Check evidence",
    "  - Command: `omp-verify evidence --run <run-id>`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const context = error.context as Record<string, unknown>;
  const runIds = context.runIds as string[];
  assert.equal(runIds.length, 3);
  const firstRunId = runIds[0];
  assert.ok((error.message as string).includes(firstRunId), error.message as string);
  assert.ok((error.message as string).includes("missing summary.json"), error.message as string);
  assert.match(error.message as string, /^Proof failed at evidence: /);
  assert.equal(error.fix, `omp-verify evidence --run ${firstRunId}`);
  assert.equal(context.proven, null);

  const phases = context.phases as Array<Record<string, unknown>>;
  const evidencePhases = phases.filter((phase) => phase.phase === "evidence");
  assert.equal(evidencePhases.length, 3);
  assert.equal(evidencePhases[0]?.ok, false);
  assert.equal(evidencePhases[1]?.ok, false);
  assert.equal(evidencePhases[2]?.ok, true);
  const evidence = context.evidence as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 3);
  assert.equal(evidence[0]?.runId, firstRunId);
  assert.equal((evidence[0]?.files as string[]).includes("summary.json"), false);

  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 3);
  for (const state of runs) {
    assert.equal(typeof state.cleanedAt, "string");
    assert.equal(existsSync(state.scratchDir), false);
    assert.ok(existsSync(state.evidenceDir));
  }
});

test("Story 17: proof run selects the first feature in index link order and lists ids in that order", async () => {
  const testEnv = ompEnv();
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  const featureLines = (title: string): string => {
    const lines = [
      `# ${title}`,
      "",
      "Summary line",
      "",
      "## Sub-features",
      "",
      `- ${title}`,
      "",
      "## How to get to it (user POV)",
      "",
      `Run ${title}.`,
      "",
      "## Driving it with omp-verify",
      "",
      "- Preconditions:",
      "  - none",
      "- Step 1: Run help",
      `  - Command: \`omp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help\``,
      "  - Result: exit 0",
      "- Step 2: Check evidence",
      "  - Command: `omp-verify evidence --run <run-id>`",
      "  - Result: exit 0",
      "",
      "## Gotchas",
      "",
      "- none",
      "",
    ];
    return lines.join("\n");
  };
  writeFileSync(join(featuresDir, "y.md"), featureLines("y"));
  writeFileSync(
    join(featuresDir, "README.md"),
    [
      "# Features",
      "",
      "- [y](y.md)",
      "- [x](x.md)",
      "",
    ].join("\n"),
  );
  const beforeConfig = readFileSync(configPath, "utf8");

  const dry = await spawnCli(["proof", "run", "--dry-run"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  const dryData = parseJsonObject(dry.stdout).data as Record<string, unknown>;
  assert.equal(dryData.feature, "y");

  const unknown = await spawnCli(["proof", "run", "--feature", "nope"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr);
  const error = parseJsonObject(unknown.stdout).error as Record<string, unknown>;
  assert.equal(error.fix, "omp-verify proof run --feature y");
  assert.ok((error.message as string).includes("y, x"), error.message as string);
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 13: proof run --dry-run on an omp surface keeps <run-id> in the plan", async () => {
  const testEnv = ompEnv();
  const { repo, configPath } = await initFixture("omp-extension", testEnv);
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(
    ["proof", "run", "--dry-run", "--omp-bin", "/fake/omp"],
    { cwd: repo, env: testEnv.env },
  );

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.equal(data.dryRun, true);
  assert.equal(data.feature, "shout");
  assert.equal(data.surface, "omp-extension");
  const plan = data.plan as Array<{ phase: string; argv: string[] }>;
  assert.deepEqual(
    plan.map((entry) => entry.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  assert.deepEqual(plan[0]?.argv, [
    "omp-verify",
    "omp",
    "launch",
    "--omp-bin",
    "/fake/omp",
  ]);
  assert.deepEqual(plan[1]?.argv, [
    "omp-verify",
    "doctor",
    "--run",
    "<run-id>",
    "--omp-bin",
    "/fake/omp",
  ]);
  assert.deepEqual(plan[2]?.argv, [
    "omp-verify",
    "omp",
    "prompt",
    "--run",
    "<run-id>",
    "--",
    "Use the shout tool once with a minimal valid input, then reply done.",
  ]);
  assert.ok(
    plan.slice(4).every((entry) => entry.argv.includes("<run-id>")),
    JSON.stringify(plan),
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 17: proof run adopts and cleans a run created by a timed-out phase", async (t) => {
  const testEnv = ompEnv();
  const base = dirname(testEnv.home);
  const pidFile = join(base, "hang.pid");
  const stopFile = join(base, "hang.stop");
  t.after(async () => {
    await stopHang(pidFile, stopFile);
    killRecorded(testEnv.home);
  });
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  writeHangFeature(repo, featuresDir, pidFile, stopFile);
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run", "--step-timeout", "2"], {
    cwd: repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const context = error.context as Record<string, unknown>;
  assert.equal(context.proven, null);

  const phases = context.phases as Array<Record<string, unknown>>;
  const drivePhase = phases.find((phase) => phase.phase === "drive");
  assert.ok(drivePhase !== undefined, JSON.stringify(phases));
  assert.equal(drivePhase.timedOut, true, JSON.stringify(drivePhase));
  assert.equal(drivePhase.ok, false, JSON.stringify(drivePhase));
  assert.equal(drivePhase.exitCode, null, JSON.stringify(drivePhase));

  const runIds = context.runIds as string[];
  assert.equal(runIds.length, 2, JSON.stringify(runIds));
  const [doctorRunId, hangRunId] = runIds;
  assert.equal(typeof doctorRunId, "string");
  assert.equal(typeof hangRunId, "string");
  assert.notEqual(doctorRunId, hangRunId);

  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 2);
  const doctorRun = runs.find((state) => state.runId === doctorRunId);
  const hangRun = runs.find((state) => state.runId === hangRunId);
  assert.ok(doctorRun !== undefined);
  assert.ok(hangRun !== undefined);
  assert.equal(typeof hangRun.proofId, "string");
  assert.equal(hangRun.proofId, doctorRun.proofId);
  assert.equal((hangRun.proofId as string).length > 0, true);
  assert.equal(typeof hangRun.cleanedAt, "string");
  assert.equal(existsSync(hangRun.scratchDir), false, "adopted run scratch removed");
  assert.ok(existsSync(hangRun.evidenceDir));

  const evidence = context.evidence as Array<Record<string, unknown>>;
  assert.deepEqual(
    evidence.map((entry) => entry.runId),
    [doctorRunId, hangRunId],
  );
  const doctorEvidence = evidence[0];
  const hangEvidence = evidence[1];
  assert.equal(doctorEvidence?.cleaned, true);
  assert.equal(hangEvidence?.cleaned, true);
  const doctorFiles = doctorEvidence?.files as string[];
  assert.ok(doctorFiles.includes("events.jsonl"), JSON.stringify(doctorFiles));
  assert.ok(doctorFiles.includes("summary.json"), JSON.stringify(doctorFiles));
  const hangFiles = hangEvidence?.files as string[];
  assert.ok(hangFiles.includes("events.jsonl"), JSON.stringify(hangFiles));

  const evidencePhases = phases.filter((phase) => phase.phase === "evidence");
  assert.equal(evidencePhases.length, 2);
  const hangEvidencePhase = evidencePhases.find((phase) =>
    (phase.argv as string[]).includes(hangRunId),
  );
  assert.ok(hangEvidencePhase !== undefined);
  assert.equal(hangEvidencePhase.ok, false, JSON.stringify(hangEvidencePhase));

  assertNoRecordedPidAlive(testEnv.home);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});

test("Story 17: proof run leaves runs without its proofId untouched", async (t) => {
  const testEnv = ompEnv();
  const base = dirname(testEnv.home);
  const sentinel = join(base, "decoy.stop");
  const pidFile = join(base, "hang.pid");
  const stopFile = join(base, "hang.stop");
  const decoyPromises: Array<Promise<unknown>> = [];
  const decoyRunIds: string[] = [];
  t.after(async () => {
    await stopHang(pidFile, stopFile);
    writeFileSync(sentinel, "");
    await Promise.allSettled(decoyPromises);
    for (const runId of decoyRunIds) {
      await spawnCli(["cleanup", "--run", runId], { cwd: base, env: testEnv.env });
    }
    killRecorded(testEnv.home);
  });
  const { repo, featuresDir } = await initFixture("node-cli", testEnv);
  writeFileSync(
    join(repo, "sleep.js"),
    [
      'const fs = require("node:fs");',
      "const sentinel = process.argv[2];",
      "const deadline = Date.now() + 60000;",
      "const timer = setInterval(() => {",
      "  if (fs.existsSync(sentinel) || Date.now() >= deadline) clearInterval(timer);",
      "}, 50);",
      "",
    ].join("\n"),
  );

  const runsDir = join(testEnv.home, "runs");
  decoyPromises.push(
    spawnCli(["cli", "run", "--", "node", join(repo, "sleep.js"), sentinel], {
      cwd: repo,
      env: testEnv.env,
    }),
  );
  await waitForRunCount(runsDir, 1);
  const idA = readdirSync(runsDir).find((name) =>
    existsSync(join(runsDir, name, "state.json")),
  );
  assert.ok(idA !== undefined);
  decoyRunIds.push(idA);

  decoyPromises.push(
    spawnCli(["cli", "run", "--", "node", join(repo, "sleep.js"), sentinel], {
      cwd: repo,
      env: { ...testEnv.env, OMP_VERIFY_PROOF_ID: "decoy-other-proof" },
    }),
  );
  await waitForRunCount(runsDir, 2);
  const idB = readdirSync(runsDir).find(
    (name) => name !== idA && existsSync(join(runsDir, name, "state.json")),
  );
  assert.ok(idB !== undefined);
  decoyRunIds.push(idB);
  await waitForRecordedPids(runsDir, [idA, idB]);

  const stateAPath = join(runsDir, idA, "state.json");
  const stateBPath = join(runsDir, idB, "state.json");
  const stateABytes = readFileSync(stateAPath, "utf8");
  const stateBBytes = readFileSync(stateBPath, "utf8");
  const stateA = JSON.parse(stateABytes) as Record<string, unknown>;
  const stateB = JSON.parse(stateBBytes) as Record<string, unknown>;
  assert.equal("proofId" in stateA, false, JSON.stringify(stateA));
  assert.equal(stateB.proofId, "decoy-other-proof", JSON.stringify(stateB));
  const scratchA = join(runsDir, idA, "scratch");
  const scratchB = join(runsDir, idB, "scratch");
  assert.ok(existsSync(scratchA));
  assert.ok(existsSync(scratchB));

  writeHangFeature(repo, featuresDir, pidFile, stopFile);
  const result = await spawnCli(["proof", "run", "--step-timeout", "2"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const error = parseJsonObject(result.stdout).error as Record<string, unknown>;
  const context = error.context as Record<string, unknown>;
  const runIds = context.runIds as string[];
  assert.equal(runIds.includes(idA), false, JSON.stringify(runIds));
  assert.equal(runIds.includes(idB), false, JSON.stringify(runIds));

  assert.equal(readFileSync(stateAPath, "utf8"), stateABytes);
  assert.equal(readFileSync(stateBPath, "utf8"), stateBBytes);
  assert.ok(existsSync(scratchA), "decoy without proofId scratch untouched");
  assert.ok(existsSync(scratchB), "decoy with another proofId scratch untouched");
  const afterA = JSON.parse(readFileSync(stateAPath, "utf8")) as Record<string, unknown>;
  const afterB = JSON.parse(readFileSync(stateBPath, "utf8")) as Record<string, unknown>;
  assert.equal("cleanedAt" in afterA, false);
  assert.equal("cleanedAt" in afterB, false);
});

test("Story 14: proof run names the run and the unreadable evidence item when evidence exits non-zero", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath, featuresDir } = await initFixture("node-cli", testEnv);
  writeFileSync(
    join(repo, "corrupt.js"),
    [
      'const fs = require("node:fs");',
      "const target = process.argv[2];",
      'fs.writeFileSync(target, "{not json");',
      "",
    ].join("\n"),
  );
  const summaryPath = join(testEnv.home, "runs", "<run-id>", "evidence", "summary.json");
  const lines = [
    "# x",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- x",
    "",
    "## How to get to it (user POV)",
    "",
    "Run x.",
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    "- Step 1: Corrupt the summary",
    `  - Command: \`omp-verify cli run -- node <repo>/corrupt.js ${summaryPath}\``,
    "  - Result: exit 0",
    "- Step 2: Check evidence",
    "  - Command: `omp-verify evidence --run <run-id>`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));
  const beforeConfig = readFileSync(configPath, "utf8");

  const result = await spawnCli(["proof", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const context = error.context as Record<string, unknown>;
  const runIds = context.runIds as string[];
  assert.equal(runIds.length, 2);
  const doctorRunId = runIds[0];
  assert.equal(typeof doctorRunId, "string");
  assert.match(error.message as string, /^Proof failed at evidence: /);
  assert.ok((error.message as string).includes(doctorRunId), error.message as string);
  assert.ok((error.message as string).includes("Summary unreadable"), error.message as string);
  assert.ok(
    (error.message as string).includes(`evidence --run ${doctorRunId}:`),
    error.message as string,
  );
  assert.equal(error.fix, "Inspect the run's evidence directory");
  assert.equal(context.proven, null);
  assert.equal(readFileSync(configPath, "utf8"), beforeConfig);
});
