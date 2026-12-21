import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import { makeGitFixtureRepo, type FixtureKind } from "../fixtures/repos.ts";
import {
  FAKE_OMP_BIN,
  killRecorded,
  ompEnv,
  parseJsonObject,
  spawnCli,
  type OmpTestEnv,
} from "../helpers.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(repo: string, args: string[]): string {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=omp-verify-test",
      "-c",
      "user.email=omp-verify-test@example.invalid",
      ...args,
    ],
    { cwd: repo, env: GIT_ENV, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

interface FixtureInit {
  repo: string;
  configPath: string;
  skillDir: string;
  featuresDir: string;
}

async function initFixture(
  kind: FixtureKind,
  testEnv: OmpTestEnv,
  repoName = "repo",
): Promise<FixtureInit> {
  const repo = makeGitFixtureRepo(kind, join(dirname(testEnv.home), repoName));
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

function commitSkill(repo: string, message = "verify skill"): void {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
}

function ompToolFeature(id: string, tool: string): string {
  return [
    `# ${id}`,
    "",
    `Summary for ${id}.`,
    "",
    "## Sub-features",
    "",
    `- ${id}`,
    "",
    "## How to get to it (user POV)",
    "",
    `Use ${id}.`,
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    `- Step 1: Call the ${tool} tool once`,
    `  - Command: \`omp-verify omp prompt --run <run-id> -- "Use the ${tool} tool once with a minimal valid input, then reply done."\``,
    "  - Result: exit 0",
    `- Step 2: Assert the ${tool} tool was called without error`,
    `  - Command: \`omp-verify omp tools --run <run-id> --expect-called ${tool} --expect-no-error\``,
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ].join("\n");
}

function writeSecondFeature(featuresDir: string, id = "b", tool = "shout"): void {
  writeFileSync(join(featuresDir, `${id}.md`), ompToolFeature(id, tool));
  const readmePath = join(featuresDir, "README.md");
  const readme = readFileSync(readmePath, "utf8");
  writeFileSync(readmePath, `${readme.trimEnd()}\n- [${id}](${id}.md)\n`);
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

function assertRunsCleaned(home: string): void {
  const runs = readRuns(home);
  assert.ok(runs.length > 0, "expected at least one run");
  for (const state of runs) {
    assert.equal(typeof state.cleanedAt, "string", `run ${state.runId} cleaned`);
    assert.equal(existsSync(state.scratchDir), false, `scratch removed for ${state.runId}`);
    assert.equal(existsSync(state.evidenceDir), true, `evidence kept for ${state.runId}`);
    for (const entry of state.pids) {
      assert.equal(
        procIdentity(entry.pid).alive,
        false,
        `recorded ${entry.role} pid ${entry.pid} of run ${state.runId} must be dead`,
      );
    }
  }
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

function stopHang(pidFile: string, stopFile: string): void {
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

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface ReportShape {
  passId: string;
  createdAt: string;
  driverVersion: string;
  repoRoot: string;
  configPath: string;
  mapDir: string;
  base: { head: string; skillFiles: Record<string, string> };
  features: string[];
  drives: Array<{
    feature: string;
    at: string;
    ok: boolean;
    failedPhase: string | null;
    failedStep: { n: number; action: string; command: string[]; error: string } | null;
    failedCommand: { argv: string[]; error: string } | null;
    doctor: Array<{
      at: string;
      when: string;
      ok: boolean;
      detail: string;
      runId: string | null;
    }>;
    runIds: string[];
    evidenceDirs: string[];
    featureSha256: string;
    configSha256: string;
  }>;
  doctorFailures: number;
  marks: unknown[];
}

function readReport(path: string): ReportShape {
  return JSON.parse(readFileSync(path, "utf8")) as ReportShape;
}

test("Story 19: maintain run drives every feature in index order and writes the pass report outside the repo", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, configPath, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const head = git(repo, ["rev-parse", "HEAD"]).trim();
  const beforeTree = snapshotTree(repo);
  const featurePaths = ["shout", "b"].map((id) => join(featuresDir, `${id}.md`));
  const featureHashes = featurePaths.map((path) => sha256(readFileSync(path)));
  const configSha = sha256(readFileSync(configPath));
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const result = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "maintain run");
  const data = body.data as Record<string, unknown>;
  const passId = data.passId as string;
  assert.match(passId, /^mv-\d{14}-[0-9a-f]{6}$/);
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");
  assert.equal(data.reportPath, reportPath);
  assert.equal(data.doctorFailures, 0);
  assert.deepEqual(data.features, ["shout", "b"]);
  assert.equal(existsSync(reportPath), true);

  const report = readReport(reportPath);
  assert.deepEqual(Object.keys(report).sort(), [
    "base",
    "configPath",
    "createdAt",
    "doctorFailures",
    "driverVersion",
    "drives",
    "features",
    "mapDir",
    "marks",
    "passId",
    "repoRoot",
  ]);
  assert.equal(report.passId, passId);
  assert.ok(!Number.isNaN(Date.parse(report.createdAt)));
  assert.equal(report.driverVersion, "0.1.0");
  assert.equal(report.repoRoot, repo);
  assert.equal(report.configPath, configPath);
  assert.equal(report.mapDir, featuresDir);
  assert.equal(report.base.head, head);
  const skillFiles = report.base.skillFiles;
  assert.deepEqual(Object.keys(skillFiles).sort(), [
    ".omp/skills/verify/SKILL.md",
    ".omp/skills/verify/config.json",
    ".omp/skills/verify/features/README.md",
    ".omp/skills/verify/features/b.md",
    ".omp/skills/verify/features/shout.md",
  ]);
  for (const [rel, hash] of Object.entries(skillFiles)) {
    assert.equal(hash, sha256(readFileSync(join(repo, rel))), rel);
  }
  assert.deepEqual(report.features, ["shout", "b"]);
  assert.deepEqual(report.marks, []);
  assert.equal(report.doctorFailures, 0);
  assert.equal(report.drives.length, 2);
  assert.deepEqual(
    report.drives.map((drive) => drive.feature),
    ["shout", "b"],
  );
  const dataDriven = data.driven as ReportShape["drives"];
  assert.deepEqual(dataDriven, report.drives);

  const allRunIds = new Set<string>();
  report.drives.forEach((drive, index) => {
    assert.equal(drive.ok, true, JSON.stringify(drive));
    assert.equal(drive.failedPhase, null);
    assert.equal(drive.failedStep, null);
    assert.ok(!Number.isNaN(Date.parse(drive.at)));
    assert.ok(drive.doctor.length >= 1, JSON.stringify(drive.doctor));
    assert.equal(drive.doctor[0]?.when, "before-first-drive");
    assert.equal(drive.doctor[0]?.ok, true);
    assert.equal(typeof drive.doctor[0]?.detail, "string");
    assert.equal(drive.doctor[0]?.runId, drive.runIds[0]);
    assert.equal(drive.runIds.length, 1);
    assert.equal(drive.evidenceDirs.length, 1);
    const runId = drive.runIds[0] as string;
    assert.ok(!allRunIds.has(runId), "each feature gets its own launch");
    allRunIds.add(runId);
    const evidenceDir = drive.evidenceDirs[0] as string;
    assert.equal(existsSync(evidenceDir), true);
    assert.equal(existsSync(join(evidenceDir, "events.jsonl")), true);
    assert.equal(existsSync(join(evidenceDir, "summary.json")), true);
    assert.equal(drive.featureSha256, featureHashes[index]);
    assert.equal(drive.configSha256, configSha);
  });

  const runs = readRuns(testEnv.home);
  assert.equal(runs.length, 2);
  assert.deepEqual(
    runs.map((state) => state.runId).sort(),
    [...allRunIds].sort(),
  );
  for (const state of runs) {
    assert.equal(typeof state.cleanedAt, "string");
    assert.equal(existsSync(state.scratchDir), false);
    assert.equal(existsSync(state.evidenceDir), true);
  }
  assert.ok(existsSync(fake.recordPath));
  assert.deepEqual(snapshotTree(repo), beforeTree, "maintain run wrote nothing in the repo");
});

test("Story 19: maintain run drives every feature again when source files are unchanged", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const first = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstData = parseJsonObject(first.stdout).data as Record<string, unknown>;
  const firstPassId = firstData.passId as string;

  const second = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  const secondData = parseJsonObject(second.stdout).data as Record<string, unknown>;
  const secondPassId = secondData.passId as string;
  assert.notEqual(secondPassId, firstPassId);
  assert.deepEqual(secondData.features, ["shout", "b"]);
  assert.equal((secondData.driven as unknown[]).length, 2);

  const secondReport = readReport(
    join(testEnv.home, "maintain", secondPassId, "report.json"),
  );
  assert.deepEqual(
    secondReport.drives.map((drive) => drive.feature),
    ["shout", "b"],
  );
  assert.ok(secondReport.drives.every((drive) => drive.ok === true));
  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 4);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 19: a failed step 2 records failedStep, runs doctor again, drives the other feature, and exits 1 naming the failed feature", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  const shoutPath = join(featuresDir, "shout.md");
  const shout = readFileSync(shoutPath, "utf8")
    .replace("--expect-called shout", "--expect-called btool")
    .replace(
      "Assert the shout tool was called without error",
      "Assert the btool tool was called without error",
    );
  writeFileSync(shoutPath, shout);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const result = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "maintain run");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("shout"), error.message as string);
  const context = error.context as Record<string, unknown>;
  const passId = context.passId as string;
  assert.equal(error.fix, `omp-verify maintain outcome --pass ${passId}`);
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");
  assert.equal(context.reportPath, reportPath);
  assert.equal(context.doctorFailures, 0);
  assert.deepEqual(context.features, ["shout", "b"]);
  assert.equal((context.driven as unknown[]).length, 2);

  const report = readReport(reportPath);
  assert.deepEqual(report.drives, context.driven);
  assert.equal(report.doctorFailures, 0);
  assert.deepEqual(
    report.drives.map((drive) => drive.feature),
    ["shout", "b"],
  );
  const [failedDrive, passedDrive] = report.drives;
  assert.ok(failedDrive !== undefined && passedDrive !== undefined);
  assert.equal(failedDrive.ok, false);
  assert.equal(failedDrive.failedPhase, "drive");
  assert.equal(failedDrive.failedStep?.n, 2);
  assert.equal(failedDrive.failedStep?.action, "Assert the btool tool was called without error");
  const command = failedDrive.failedStep?.command ?? [];
  assert.equal(command[0], "omp-verify");
  assert.deepEqual(command.slice(1, 3), ["--config", report.configPath]);
  assert.ok(command.includes("omp") && command.includes("tools"), JSON.stringify(command));
  assert.ok(command.includes("--expect-called") && command.includes("btool"));
  assert.ok((failedDrive.failedStep?.error ?? "").includes("btool"));
  assert.equal(failedDrive.doctor.length, 2, JSON.stringify(failedDrive.doctor));
  assert.equal(failedDrive.doctor[0]?.when, "before-first-drive");
  assert.equal(failedDrive.doctor[0]?.ok, true);
  assert.equal(failedDrive.doctor[1]?.when, "after-failed-drive");
  assert.equal(failedDrive.doctor[1]?.ok, true);
  assert.equal(failedDrive.runIds.length, 1);
  const evidenceDir = failedDrive.evidenceDirs[0] as string;
  assert.equal(existsSync(join(evidenceDir, "events.jsonl")), true);

  assert.equal(passedDrive.ok, true);
  assert.equal(passedDrive.feature, "b");
  assert.equal(passedDrive.failedPhase, null);
  assert.equal(passedDrive.failedStep, null);
  assert.equal(passedDrive.doctor.length, 1);
  assert.equal(passedDrive.doctor[0]?.when, "before-first-drive");
  assert.equal(passedDrive.runIds.length, 1);
  assert.notEqual(passedDrive.runIds[0], failedDrive.runIds[0]);

  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 2);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 19: doctor failure before the first drive stops the pass, counts doctorFailures, and blocks a third drive", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);
  const fake = fakeEnv(testEnv, "maintain-doctor-fail.json");

  const first = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(first.code, 1, first.stdout + first.stderr);
  const firstBody = parseJsonObject(first.stdout);
  assert.equal(firstBody.ok, false);
  assert.equal(firstBody.command, "maintain run");
  const firstError = firstBody.error as Record<string, unknown>;
  assert.equal(firstError.code, "check_failed");
  const firstContext = firstError.context as Record<string, unknown>;
  const passId = firstContext.passId as string;
  assert.equal(firstError.message, "Doctor failed for shout");
  assert.equal(
    firstError.fix,
    `fix the skill drift doctor names, then omp-verify maintain run --pass ${passId}`,
  );
  assert.equal(firstContext.doctorFailures, 1);
  assert.equal((firstContext.driven as unknown[]).length, 1);
  assert.deepEqual(firstContext.features, ["shout", "b"]);
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");
  assert.equal(firstContext.reportPath, reportPath);
  const firstReport = readReport(reportPath);
  assert.equal(firstReport.doctorFailures, 1);
  assert.equal(firstReport.drives.length, 1);
  const doctorDrive = firstReport.drives[0];
  assert.equal(doctorDrive?.feature, "shout");
  assert.equal(doctorDrive?.ok, false);
  assert.equal(doctorDrive?.failedPhase, "doctor");
  assert.equal(doctorDrive?.failedStep, null);
  assert.equal(doctorDrive?.doctor.length, 1);
  assert.equal(doctorDrive?.doctor[0]?.when, "before-first-drive");
  assert.equal(doctorDrive?.doctor[0]?.ok, false);
  assert.ok((doctorDrive?.doctor[0]?.detail ?? "").length > 0);
  assert.equal(doctorDrive?.runIds.length, 1);
  assert.equal(existsSync(doctorDrive?.evidenceDirs[0] as string), true);
  assert.ok(!readFileSync(fake.recordPath, "utf8").includes('"type":"prompt"'));
  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 1);

  const second = await spawnCli(
    ["maintain", "run", "--pass", passId, "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(second.code, 1, second.stdout + second.stderr);
  const secondError = (parseJsonObject(second.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(secondError.code, "check_failed");
  assert.equal(secondError.message, "Doctor failed for shout");
  assert.equal(secondError.fix, `omp-verify maintain outcome --pass ${passId}`);
  const secondContext = secondError.context as Record<string, unknown>;
  assert.equal(secondContext.doctorFailures, 2);
  assert.equal((secondContext.driven as unknown[]).length, 1);
  const secondReport = readReport(reportPath);
  assert.equal(secondReport.doctorFailures, 2);
  assert.equal(secondReport.drives.length, 2);
  assert.equal(secondReport.drives[1]?.failedPhase, "doctor");
  assert.equal(secondReport.drives[1]?.feature, "shout");
  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 2);

  const third = await spawnCli(
    ["maintain", "run", "--pass", passId, "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(third.code, 2, third.stdout + third.stderr);
  const thirdBody = parseJsonObject(third.stdout);
  assert.equal(thirdBody.ok, false);
  assert.equal(thirdBody.command, "maintain run");
  const thirdError = thirdBody.error as Record<string, unknown>;
  assert.equal(thirdError.code, "precondition");
  assert.equal(thirdError.fix, `omp-verify maintain outcome --pass ${passId}`);
  const thirdReport = readReport(reportPath);
  assert.equal(thirdReport.doctorFailures, 2);
  assert.equal(thirdReport.drives.length, 2);
  assert.equal(readRuns(testEnv.home).length, 2);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 19: maintain run --pass --feature re-drives only that feature and rejects unknown features and passes", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const first = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstData = parseJsonObject(first.stdout).data as Record<string, unknown>;
  const passId = firstData.passId as string;
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");

  const redrive = await spawnCli(
    ["maintain", "run", "--pass", passId, "--feature", "b", "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(redrive.code, 0, redrive.stdout + redrive.stderr);
  const redriveData = parseJsonObject(redrive.stdout).data as Record<string, unknown>;
  assert.equal(redriveData.passId, passId);
  assert.equal(redriveData.reportPath, reportPath);
  assert.deepEqual(redriveData.features, ["b"]);
  const driven = redriveData.driven as ReportShape["drives"];
  assert.equal(driven.length, 1);
  assert.equal(driven[0]?.feature, "b");
  assert.equal(driven[0]?.ok, true);
  const report = readReport(reportPath);
  assert.deepEqual(report.features, ["shout", "b"]);
  assert.equal(report.drives.length, 3);
  assert.deepEqual(
    report.drives.map((drive) => drive.feature),
    ["shout", "b", "b"],
  );
  assert.deepEqual(report.drives[2], driven[0]);
  assert.equal(existsSync(report.drives[2]?.evidenceDirs[0] as string), true);
  assert.equal(readRuns(testEnv.home).length, 3);

  const unknownFeature = await spawnCli(
    ["maintain", "run", "--pass", passId, "--feature", "nope", "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(unknownFeature.code, 2, unknownFeature.stdout + unknownFeature.stderr);
  const unknownError = (
    parseJsonObject(unknownFeature.stdout).error ?? {}
  ) as Record<string, unknown>;
  assert.equal(unknownError.code, "usage");
  assert.ok((unknownError.message as string).includes("nope"));
  assert.ok((unknownError.message as string).includes("shout, b"));
  assert.equal(unknownError.fix, `omp-verify maintain run --pass ${passId} --feature shout`);
  assert.equal(readRuns(testEnv.home).length, 3);

  const invalidPass = await spawnCli(
    ["maintain", "run", "--pass", "../evil", "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(invalidPass.code, 2, invalidPass.stdout + invalidPass.stderr);
  const invalidError = (
    parseJsonObject(invalidPass.stdout).error ?? {}
  ) as Record<string, unknown>;
  assert.equal(invalidError.code, "precondition");
  assert.equal(invalidError.fix, "omp-verify maintain run");

  const missingPass = await spawnCli(
    ["maintain", "run", "--pass", "mv-20260101000000-abcdef", "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: fake.env },
  );
  assert.equal(missingPass.code, 2, missingPass.stdout + missingPass.stderr);
  const missingError = (
    parseJsonObject(missingPass.stdout).error ?? {}
  ) as Record<string, unknown>;
  assert.equal(missingError.code, "precondition");
  assert.equal(missingError.fix, "omp-verify maintain run");
  assert.equal(readRuns(testEnv.home).length, 3);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

function cliFeature(id: string): string {
  return [
    `# ${id}`,
    "",
    `Summary for ${id}.`,
    "",
    "## Sub-features",
    "",
    `- ${id}`,
    "",
    "## How to get to it (user POV)",
    "",
    `Run ${id}.`,
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    "  - none",
    `- Step 1: Run ${id} help`,
    "  - Command: `omp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help`",
    "  - Result: exit 0",
    "- Step 2: Check evidence",
    "  - Command: `omp-verify evidence --run <run-id>`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ].join("\n");
}

test("Story 19: maintain run on node-cli drives each feature through cli run, cleans every run, and keeps evidence", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("node-cli", testEnv);
  writeFileSync(join(featuresDir, "y.md"), cliFeature("y"));
  const readmePath = join(featuresDir, "README.md");
  writeFileSync(
    readmePath,
    `${readFileSync(readmePath, "utf8").trimEnd()}\n- [y](y.md)\n`,
  );
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);

  const result = await spawnCli(["maintain", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "maintain run");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(data.features, ["x", "y"]);
  const reportPath = data.reportPath as string;
  const report = readReport(reportPath);
  assert.equal(report.drives.length, 2);
  assert.deepEqual(
    report.drives.map((drive) => drive.feature),
    ["x", "y"],
  );
  const allRunIds: string[] = [];
  for (const drive of report.drives) {
    assert.equal(drive.ok, true, JSON.stringify(drive));
    assert.equal(drive.failedPhase, null);
    assert.equal(drive.failedStep, null);
    assert.equal(drive.doctor.length, 1);
    assert.equal(drive.doctor[0]?.when, "before-first-drive");
    assert.equal(drive.doctor[0]?.ok, true);
    assert.equal(drive.runIds.length, 2, JSON.stringify(drive.runIds));
    assert.equal(drive.evidenceDirs.length, 2);
    for (const evidenceDir of drive.evidenceDirs) {
      assert.equal(existsSync(join(evidenceDir, "events.jsonl")), true);
      assert.equal(existsSync(join(evidenceDir, "summary.json")), true);
    }
    allRunIds.push(...drive.runIds);
  }
  assert.equal(new Set(allRunIds).size, 4);
  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 4);
  for (const state of readRuns(testEnv.home)) {
    assert.equal(allRunIds.includes(state.runId), true);
  }
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

function whichCommand(name: string): string {
  const result = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  assert.equal(result.status, 0, `command -v ${name}: ${result.stderr}`);
  return result.stdout.trim();
}

test("Story 19: maintain run checks preconditions 1, 2, 3, and 5 before starting any run", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));

  const noConfigRepo = makeGitFixtureRepo("node-cli", join(dirname(testEnv.home), "noconfig"));
  const noConfig = await spawnCli(["maintain", "run"], {
    cwd: noConfigRepo,
    env: testEnv.env,
  });
  assert.equal(noConfig.code, 2, noConfig.stdout + noConfig.stderr);
  const noConfigError = (parseJsonObject(noConfig.stdout).error ?? {}) as Record<
    string,
    unknown
  >;
  assert.equal(noConfigError.code, "precondition");
  assert.ok((noConfigError.message as string).includes("No verify skill found"));
  assert.equal(noConfigError.fix, "omp-verify init");

  const surfaceFixture = await initFixture("node-cli", testEnv, "badsurface");
  const surfaceConfig = JSON.parse(
    readFileSync(surfaceFixture.configPath, "utf8"),
  ) as Record<string, unknown>;
  surfaceConfig.surface = "bogus";
  writeFileSync(surfaceFixture.configPath, `${JSON.stringify(surfaceConfig, null, 2)}\n`);
  const badSurface = await spawnCli(["maintain", "run"], {
    cwd: surfaceFixture.repo,
    env: testEnv.env,
  });
  assert.equal(badSurface.code, 2, badSurface.stdout + badSurface.stderr);
  const badSurfaceError = (parseJsonObject(badSurface.stdout).error ?? {}) as Record<
    string,
    unknown
  >;
  assert.equal(badSurfaceError.code, "precondition");
  assert.ok((badSurfaceError.message as string).includes("bogus"));
  assert.equal(
    badSurfaceError.fix,
    `set surface in ${surfaceFixture.configPath} or rerun omp-verify init --force`,
  );

  const mapFixture = await initFixture("node-cli", testEnv, "badmap");
  const mapFeature = join(mapFixture.featuresDir, "x.md");
  writeFileSync(
    mapFeature,
    readFileSync(mapFeature, "utf8").replace("## Gotchas", "## Wrong heading"),
  );
  const badMap = await spawnCli(["maintain", "run"], {
    cwd: mapFixture.repo,
    env: testEnv.env,
  });
  assert.equal(badMap.code, 1, badMap.stdout + badMap.stderr);
  const badMapBody = parseJsonObject(badMap.stdout);
  assert.equal(badMapBody.ok, false);
  const badMapError = (badMapBody.error ?? {}) as Record<string, unknown>;
  assert.equal(badMapError.code, "check_failed");
  assert.equal(badMapError.fix, "omp-verify map check");
  const mapCheck = (badMapError.context as Record<string, unknown>).mapCheck as {
    ok: boolean;
  };
  assert.equal(mapCheck.ok, false);

  const lifecycleFixture = await initFixture("node-cli", testEnv, "lifecycle");
  const lifecycleLines = [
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
    "",
    "## Gotchas",
    "",
    "- none",
    "",
  ];
  writeFileSync(join(lifecycleFixture.featuresDir, "x.md"), lifecycleLines.join("\n"));
  commitSkill(lifecycleFixture.repo);
  const lifecycleLine = lifecycleLines.indexOf("- Step 1: Clean up early") + 1;
  const lifecycle = await spawnCli(["maintain", "run"], {
    cwd: lifecycleFixture.repo,
    env: testEnv.env,
  });
  assert.equal(lifecycle.code, 2, lifecycle.stdout + lifecycle.stderr);
  const lifecycleError = (parseJsonObject(lifecycle.stdout).error ?? {}) as Record<
    string,
    unknown
  >;
  assert.equal(lifecycleError.code, "precondition");
  assert.ok(
    (lifecycleError.message as string).includes(`x.md:${lifecycleLine}`),
    lifecycleError.message as string,
  );
  assert.equal(
    lifecycleError.fix,
    "remove the lifecycle step; proof run launches, stops and cleans up itself",
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);
});

test("Story 23: maintain run refuses a mismatched config pin before preconditions", async () => {
  const testEnv = ompEnv();
  const { repo, configPath } = await initFixture("node-cli", testEnv, "pinrepo");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    driver: { name: string; version: string };
  };
  config.driver.version = "0.0.0";
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const result = await spawnCli(["maintain", "run"], { cwd: repo, env: testEnv.env });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const error = (parseJsonObject(result.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.equal(error.message, "config pins 0.0.0, driver is 0.1.0");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);

  const featureResult = await spawnCli(["maintain", "run", "--feature", "b"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(featureResult.code, 2, featureResult.stdout + featureResult.stderr);
  const featureError = (parseJsonObject(featureResult.stdout).error ?? {}) as Record<
    string,
    unknown
  >;
  assert.equal(featureError.code, "precondition");
  assert.equal(featureError.message, "config pins 0.0.0, driver is 0.1.0");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);
});

test("Story 19: maintain run refuses dirty paths outside .omp/skills/verify/ and allows untracked skill files", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, skillDir } = await initFixture("omp-extension", testEnv);
  commitSkill(repo);
  writeFileSync(join(repo, "src", "extension.ts"), `${readFileSync(join(repo, "src", "extension.ts"), "utf8")}// dirty\n`);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");

  const dirty = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(dirty.code, 2, dirty.stdout + dirty.stderr);
  const dirtyError = (parseJsonObject(dirty.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(dirtyError.code, "precondition");
  assert.ok((dirtyError.message as string).includes("src/extension.ts"));
  assert.equal(
    dirtyError.fix,
    "commit or stash the changes outside .omp/skills/verify/, then omp-verify maintain run",
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);

  git(repo, ["checkout", "--", "src/extension.ts"]);
  writeFileSync(join(skillDir, "notes.md"), "untracked skill note\n");
  const beforeTree = snapshotTree(repo);
  const allowed = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(allowed.code, 0, allowed.stdout + allowed.stderr);
  const data = parseJsonObject(allowed.stdout).data as Record<string, unknown>;
  const report = readReport(data.reportPath as string);
  const notesHash = sha256(readFileSync(join(skillDir, "notes.md")));
  assert.equal(report.base.skillFiles[".omp/skills/verify/notes.md"], notesHash);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 19: maintain run requires git on PATH", async () => {
  const testEnv = ompEnv();
  const { repo } = await initFixture("node-cli", testEnv, "nogit-repo");
  commitSkill(repo);
  const binDir = mkdtempSync(join(dirname(testEnv.home), "nogit-bin-"));
  symlinkSync(process.execPath, join(binDir, "node"));
  for (const name of ["realpath", "readlink", "dirname"]) {
    symlinkSync(whichCommand(name), join(binDir, name));
  }

  const result = await spawnCli(["maintain", "run"], {
    cwd: repo,
    env: { ...testEnv.env, PATH: binDir },
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const error = (parseJsonObject(result.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("git"), error.message as string);
  assert.ok((error.fix as string).includes("git"), error.fix as string);
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 19: maintain run refuses a git status error and names the git command and error", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo } = await initFixture("node-cli", testEnv, "git-error-repo");
  commitSkill(repo);
  writeFileSync(join(repo, ".git", "index"), "corrupt index\n");
  assert.ok(git(repo, ["rev-parse", "--verify", "HEAD"]).trim().length > 0);
  const result = await spawnCli(["maintain", "run"], { cwd: repo, env: testEnv.env });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = (body.error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const message = error.message as string;
  assert.ok(message.includes("git status"), message);
  assert.ok(message.includes("fatal: .git/index"), message);
  assert.ok(message.includes("128"), message);
  assert.equal(error.fix, "fix the git error above, then omp-verify maintain run");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);
});

test("Story 19: maintain run --pass refuses a report created for another repo", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const owner = await initFixture("omp-extension", testEnv, "repo-owner");
  writeSecondFeature(owner.featuresDir);
  commitSkill(owner.repo);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");
  const created = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: owner.repo,
    env: fake.env,
  });
  assert.equal(created.code, 0, created.stdout + created.stderr);
  const passId = (parseJsonObject(created.stdout).data as Record<string, unknown>)
    .passId as string;
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");
  const reportBytes = readFileSync(reportPath, "utf8");
  const runsBefore = readRuns(testEnv.home).length;

  const other = await initFixture("omp-extension", testEnv, "repo-other");
  writeSecondFeature(other.featuresDir);
  commitSkill(other.repo);
  const beforeTree = snapshotTree(other.repo);
  const refused = await spawnCli(
    ["maintain", "run", "--pass", passId, "--omp-bin", FAKE_OMP_BIN],
    { cwd: other.repo, env: fake.env },
  );
  assert.equal(refused.code, 2, refused.stdout + refused.stderr);
  const body = parseJsonObject(refused.stdout);
  assert.equal(body.ok, false);
  const error = (body.error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes(passId), error.message as string);
  assert.equal(error.fix, "omp-verify maintain run");
  assert.equal(readRuns(testEnv.home).length, runsBefore);
  assert.equal(readFileSync(reportPath, "utf8"), reportBytes);
  assert.deepEqual(snapshotTree(other.repo), beforeTree);
});

test("Story 19: maintain run --feature without --pass is a usage error before preconditions", async () => {
  const testEnv = ompEnv();
  const repo = makeGitFixtureRepo("node-cli", join(dirname(testEnv.home), "noconfig"));
  const result = await spawnCli(["maintain", "run", "--feature", "b"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "usage");
  assert.ok((error.message as string).includes("--feature"));
  assert.ok((error.message as string).includes("--pass"));
  assert.equal(error.fix, "omp-verify maintain run --pass <passId> --feature <id>");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 13: maintain run --dry-run plans every feature without starting runs or writing a report", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  const secondPath = join(featuresDir, "b.md");
  writeFileSync(
    secondPath,
    readFileSync(secondPath, "utf8").replace(
      "minimal valid input",
      "minimal valid input from <repo>",
    ),
  );
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);

  const result = await spawnCli(
    ["maintain", "run", "--dry-run", "--omp-bin", FAKE_OMP_BIN],
    { cwd: repo, env: testEnv.env },
  );

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "maintain run");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.dryRun, true);
  assert.equal(data.passId, null);
  const features = data.features as Array<{
    id: string;
    plan: Array<{ phase: string; argv: string[] }>;
  }>;
  assert.deepEqual(
    features.map((entry) => entry.id),
    ["shout", "b"],
  );
  assert.deepEqual(
    features[0]?.plan.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  assert.deepEqual(features[0]?.plan[0]?.argv, [
    "omp-verify",
    "omp",
    "launch",
    "--omp-bin",
    FAKE_OMP_BIN,
  ]);
  assert.deepEqual(features[0]?.plan[1]?.argv, [
    "omp-verify",
    "doctor",
    "--run",
    "<run-id>",
    "--omp-bin",
    FAKE_OMP_BIN,
  ]);
  for (const feature of features) {
    for (const phase of feature.plan) {
      assert.equal(phase.argv[0], "omp-verify");
      assert.ok(
        phase.argv.every((arg) => !arg.includes("<repo>")),
        JSON.stringify(phase.argv),
      );
    }
    assert.ok(feature.plan.some((phase) => phase.argv.some((arg) => arg.includes("<run-id>"))));
  }
  assert.ok(
    features[1]?.plan
      .flatMap((phase) => phase.argv)
      .some((arg) => arg.includes(repo) && !arg.includes("<repo>")),
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 13: maintain run --dry-run --pass plans selected features without writing", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("omp-extension", testEnv);
  writeSecondFeature(featuresDir);
  commitSkill(repo);
  const fake = fakeEnv(testEnv, "proof-tool-called.json");
  const first = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const passId = (parseJsonObject(first.stdout).data as Record<string, unknown>)
    .passId as string;
  const reportPath = join(testEnv.home, "maintain", passId, "report.json");
  const reportBytes = readFileSync(reportPath, "utf8");
  const beforeTree = snapshotTree(repo);
  const runsBefore = readRuns(testEnv.home).length;

  const dry = await spawnCli(
    [
      "maintain",
      "run",
      "--pass",
      passId,
      "--feature",
      "b",
      "--feature",
      "shout",
      "--dry-run",
      "--omp-bin",
      FAKE_OMP_BIN,
    ],
    { cwd: repo, env: testEnv.env },
  );
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  const data = parseJsonObject(dry.stdout).data as Record<string, unknown>;
  assert.equal(data.dryRun, true);
  assert.equal(data.passId, passId);
  const features = data.features as Array<{
    id: string;
    plan: Array<{ phase: string; argv: string[] }>;
  }>;
  assert.deepEqual(
    features.map((entry) => entry.id),
    ["shout", "b"],
  );
  assert.ok(features.every((entry) => entry.plan.length === 7));
  assert.equal(readRuns(testEnv.home).length, runsBefore);
  assert.equal(readFileSync(reportPath, "utf8"), reportBytes);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 19: maintain run kills a hanging phase at --step-timeout, then cleans runs and keeps evidence", async (t) => {
  const testEnv = ompEnv();
  const base = dirname(testEnv.home);
  const pidFile = join(base, "hang.pid");
  const stopFile = join(base, "hang.stop");
  t.after(() => {
    stopHang(pidFile, stopFile);
    killRecorded(testEnv.home);
  });
  const { repo, featuresDir } = await initFixture("node-cli", testEnv, "hangrepo");
  writeHangFeature(repo, featuresDir, pidFile, stopFile);
  commitSkill(repo);
  const beforeTree = snapshotTree(repo);

  const result = await spawnCli(["maintain", "run", "--step-timeout", "2"], {
    cwd: repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("x"));
  const context = error.context as Record<string, unknown>;
  const passId = context.passId as string;
  assert.equal(error.fix, `omp-verify maintain outcome --pass ${passId}`);
  const report = readReport(join(testEnv.home, "maintain", passId, "report.json"));
  assert.equal(report.drives.length, 1);
  const drive = report.drives[0];
  assert.equal(drive?.ok, false);
  assert.equal(drive?.failedPhase, "drive");
  assert.equal(drive?.failedStep?.n, 1);
  assert.equal(drive?.failedStep?.action, "Run the hanging command");
  assert.equal(drive?.failedStep?.error, "phase timed out");
  assert.equal(drive?.doctor.length, 2);
  assert.equal(drive?.doctor[0]?.when, "before-first-drive");
  assert.equal(drive?.doctor[0]?.ok, true);
  assert.equal(drive?.doctor[1]?.when, "after-failed-drive");
  assert.equal(drive?.doctor[1]?.ok, true);
  assert.equal(drive?.runIds.length, 3);
  assert.equal(drive?.evidenceDirs.length, 3);
  for (const evidenceDir of drive?.evidenceDirs ?? []) {
    assert.equal(existsSync(join(evidenceDir, "events.jsonl")), true);
  }
  assertRunsCleaned(testEnv.home);
  assert.equal(readRuns(testEnv.home).length, 3);
  assert.deepEqual(snapshotTree(repo), beforeTree);
});

test("Story 22: a failed doctor phase records each failed check's detail and fix in the drive record", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo } = await initFixture("omp-skill", testEnv, "skillrepo");
  commitSkill(repo);
  const baseScenario = JSON.parse(
    readFileSync(join(SCENARIOS_DIR, "proof-skill-read.json"), "utf8"),
  ) as Record<string, unknown>;
  const baseResponses = baseScenario.responses as Record<string, unknown>;
  const fake = fakeEnv(testEnv, {
    ...baseScenario,
    responses: {
      ...baseResponses,
      get_available_commands: { success: true, data: { commands: [] } },
    },
  });

  const result = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: repo,
    env: fake.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const error = (parseJsonObject(result.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "Doctor failed for hello-skill");
  const context = error.context as Record<string, unknown>;
  const report = readReport(
    join(testEnv.home, "maintain", context.passId as string, "report.json"),
  );
  const drive = report.drives[0];
  assert.equal(drive?.failedPhase, "doctor");
  const detail = drive?.doctor[0]?.detail ?? "";
  assert.ok(detail.includes("hello-skill"), detail);
  assert.ok(detail.includes("SKILL.md frontmatter"), detail);
  assert.equal(drive?.failedCommand?.error, detail);
  assertRunsCleaned(testEnv.home);
});

test("Story 22: an evidence-miss failure records the missing item, and the unreachable mark copies it", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo, featuresDir } = await initFixture("node-cli", testEnv, "missrepo");
  writeFileSync(
    join(repo, "wipe.js"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const runsDir = path.join(${JSON.stringify(testEnv.home)}, "runs");`,
      "for (const name of fs.readdirSync(runsDir)) {",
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
    "",
    "## Gotchas",
    "",
    "- Requires wipe.js to run.",
    "",
  ];
  writeFileSync(join(featuresDir, "x.md"), lines.join("\n"));
  commitSkill(repo);

  const run = await spawnCli(["maintain", "run"], { cwd: repo, env: testEnv.env });

  assert.equal(run.code, 1, run.stdout + run.stderr);
  const error = (parseJsonObject(run.stdout).error ?? {}) as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "Maintain run failed for features: x");
  const context = error.context as Record<string, unknown>;
  const passId = context.passId as string;
  const drive = readReport(
    join(testEnv.home, "maintain", passId, "report.json"),
  ).drives[0];
  assert.equal(drive?.failedPhase, "evidence");
  const failureText = drive?.failedCommand?.error ?? "";
  assert.ok(failureText.includes("missing summary.json"), failureText);
  assert.notEqual(failureText, "phase exited with code 0");

  const marked = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      passId,
      "--feature",
      "x",
      "--unreachable",
      "--prerequisite",
      "wipe.js",
    ],
    { cwd: repo, env: testEnv.env },
  );
  assert.equal(marked.code, 0, marked.stdout + marked.stderr);
  const mark = (parseJsonObject(marked.stdout).data as Record<string, unknown>)
    .mark as Record<string, unknown>;
  assert.equal(mark.kind, "unreachable");
  const route = mark.route as Record<string, unknown>;
  assert.equal(route.phase, "evidence");
  assert.equal(route.error, failureText);
  assert.ok(String(route.error).includes("missing summary.json"));
  assertRunsCleaned(testEnv.home);
});

test("Story 14: maintain run rejects a non-positive --step-timeout", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const { repo } = await initFixture("node-cli", testEnv, "timeoutrepo");
  const result = await spawnCli(["maintain", "run", "--step-timeout", "0"], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "usage");
  assert.ok((error.message as string).includes("--step-timeout"));
  assert.equal(error.fix, "omp-verify maintain run --help");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.equal(existsSync(join(testEnv.home, "maintain")), false);
});

test("Story 15: maintain run --help lists its options and examples and maintain --help lists run", async () => {
  const testEnv = ompEnv();
  const cwd = dirname(testEnv.home);
  const result = await spawnCli(["maintain", "run", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify maintain run [options]");
  assert.equal(typeof data.summary, "string");
  assert.ok((data.summary as string).length > 0);
  assert.deepEqual(data.subcommands, []);
  const options = data.options as Array<Record<string, unknown>>;
  const names = options.map((option) => option.name);
  for (const expected of [
    "--config",
    "--help",
    "--pass",
    "--feature",
    "--omp-bin",
    "--step-timeout",
    "--dry-run",
  ]) {
    assert.ok(names.includes(expected), `missing ${expected} in ${JSON.stringify(names)}`);
  }
  const feature = options.find((option) => option.name === "--feature");
  assert.equal(feature?.type, "string[]");
  const examples = data.examples as string[];
  assert.ok(examples.length >= 2, JSON.stringify(examples));
  assert.ok(examples.every((example) => example.startsWith("omp-verify maintain run")));

  const group = await spawnCli(["maintain", "--help"], { cwd, env: testEnv.env });
  assert.equal(group.code, 0, group.stdout + group.stderr);
  const groupBody = parseJsonObject(group.stdout);
  assert.equal(groupBody.ok, true);
  assert.equal(groupBody.command, "help");
  const groupData = groupBody.data as Record<string, unknown>;
  assert.equal(
    groupData.summary,
    "Drive every feature of a repo's verify skill live and decide one maintain outcome.",
  );
  const subcommands = groupData.subcommands as Array<Record<string, unknown>>;
  assert.deepEqual(
    subcommands.map((entry) => entry.name),
    ["mark", "outcome", "run"],
  );
});
