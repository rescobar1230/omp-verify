import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DriveRecord, Mark, MaintainReport } from "../../src/core/maintain.ts";
import {
  FAKE_OMP_BIN,
  killRecorded,
  ompEnv,
  parseJsonObject,
  spawnCli,
  type OmpTestEnv,
} from "../helpers.ts";
import {
  baseForRepo,
  commitSkill,
  errorContext,
  makeDriveRecord,
  makeReport,
  makeSkillFixture,
  readFixtureReport,
  sha256File,
  snapshotTree,
  writeFixtureReport,
  type SkillFixture,
} from "../fixtures/maintain-reports.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));
const PASS_ID = "mv-20261220233123-abcdef";
const AT1 = "2026-12-20T23:31:23.000Z";
const RUN_ID = "ov-20261220233123-abcdef";

async function markFixture(
  testEnv: OmpTestEnv,
  repoName = "repo",
): Promise<SkillFixture> {
  const fixture = await makeSkillFixture(testEnv, "omp-extension", repoName);
  commitSkill(fixture.repo);
  return fixture;
}

function driveFor(
  fixture: SkillFixture,
  testEnv: OmpTestEnv,
  overrides: Partial<DriveRecord> = {},
): DriveRecord {
  return makeDriveRecord({
    feature: "shout",
    at: AT1,
    ok: true,
    runIds: [RUN_ID],
    evidenceDirs: [join(testEnv.home, "runs", RUN_ID, "evidence")],
    featureSha256: sha256File(join(fixture.featuresDir, "shout.md")),
    configSha256: sha256File(fixture.configPath),
    ...overrides,
  });
}

function reportFor(
  fixture: SkillFixture,
  input: { drives?: DriveRecord[]; marks?: Mark[]; features?: string[] } = {},
  passId = PASS_ID,
): MaintainReport {
  return makeReport({
    passId,
    repoRoot: fixture.repo,
    configPath: fixture.configPath,
    mapDir: fixture.featuresDir,
    features: input.features ?? ["shout"],
    base: baseForRepo(fixture.repo),
    drives: input.drives ?? [],
    marks: input.marks ?? [],
  });
}

function errorOf(stdout: string): Record<string, unknown> {
  const body = parseJsonObject(stdout);
  assert.equal(body.ok, false, stdout);
  return body.error as Record<string, unknown>;
}

function assertReportUnchanged(
  testEnv: OmpTestEnv,
  passId: string,
  expectedBytes: string,
): void {
  const path = join(testEnv.home, "maintain", passId, "report.json");
  assert.equal(readFileSync(path, "utf8"), expectedBytes);
}

test("Story 21: maintain mark --drift appends a mark, prints {passId, mark}, and writes nothing in the worktree", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const existing: Mark = {
    feature: "shout",
    at: "2026-12-20T23:20:00.000Z",
    kind: "drift",
    note: "existing note",
    driveAt: null,
  };
  const reportPath = writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [driveFor(fixture, testEnv)], marks: [existing] }),
  );
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      PASS_ID,
      "--feature",
      "shout",
      "--drift",
      "--note",
      "tool renamed to yell",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "maintain mark");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["mark", "passId"]);
  assert.equal(data.passId, PASS_ID);
  const mark = data.mark as Mark;
  assert.equal(mark.feature, "shout");
  assert.equal(mark.kind, "drift");
  assert.equal(mark.note, "tool renamed to yell");
  assert.equal(mark.driveAt, AT1);
  assert.ok(!Number.isNaN(Date.parse(mark.at)));
  const stored = readFixtureReport(testEnv.env, PASS_ID);
  assert.equal(stored.marks.length, 2);
  assert.deepEqual(stored.marks[0], existing);
  assert.deepEqual(stored.marks[1], mark);
  assert.equal(readFileSync(reportPath, "utf8").includes('"outcome"'), false);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 21: maintain mark --drift accepts no drive with driveAt null and refuses a missing or blank note", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  writeFixtureReport(testEnv.env, reportFor(fixture));
  const noDrive = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--drift", "--note", "map fix"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(noDrive.code, 0, noDrive.stdout + noDrive.stderr);
  const noDriveMark = (parseJsonObject(noDrive.stdout).data as Record<string, unknown>)
    .mark as Mark;
  assert.equal(noDriveMark.driveAt, null);
  assert.equal(noDriveMark.kind, "drift");
  assert.equal(noDriveMark.note, "map fix");

  const reportPath = join(testEnv.home, "maintain", PASS_ID, "report.json");
  const before = readFileSync(reportPath, "utf8");
  for (const args of [
    ["--drift"],
    ["--drift", "--note", "   "],
  ]) {
    const refused = await spawnCli(
      ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", ...args],
      { cwd: fixture.repo, env: testEnv.env },
    );
    assert.equal(refused.code, 2, refused.stdout + refused.stderr);
    const error = errorOf(refused.stdout);
    assert.equal(error.code, "usage");
    assert.equal(error.fix, "omp-verify maintain mark --help");
    assertReportUnchanged(testEnv, PASS_ID, before);
  }
});

test("Story 21: maintain mark --regression needs a failed latest drive and accepts one", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const runFix = `omp-verify maintain run --pass ${PASS_ID} --feature shout`;
  const reportPath = writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [driveFor(fixture, testEnv)] }),
  );
  let before = readFileSync(reportPath, "utf8");
  const withOk = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--regression", "--note", "execute throws"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(withOk.code, 1, withOk.stdout + withOk.stderr);
  let error = errorOf(withOk.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "A regression needs a failed drive of shout in this pass");
  assert.equal(error.fix, runFix);
  assertReportUnchanged(testEnv, PASS_ID, before);

  writeFixtureReport(testEnv.env, reportFor(fixture));
  before = readFileSync(reportPath, "utf8");
  const withoutDrive = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--regression", "--note", "execute throws"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(withoutDrive.code, 1, withoutDrive.stdout + withoutDrive.stderr);
  error = errorOf(withoutDrive.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "A regression needs a failed drive of shout in this pass");
  assert.equal(error.fix, runFix);
  assertReportUnchanged(testEnv, PASS_ID, before);

  const failed = driveFor(fixture, testEnv, {
    ok: false,
    failedPhase: "drive",
    failedStep: {
      n: 2,
      action: "Assert tool",
      command: ["omp-verify", "--config", fixture.configPath, "omp", "tools", "--run", RUN_ID],
      error: "tool missing",
    },
    failedCommand: {
      argv: ["omp-verify", "--config", fixture.configPath, "omp", "tools", "--run", RUN_ID],
      error: "tool missing",
    },
  });
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [failed] }));
  const accepted = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--regression", "--note", "execute throws"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
  const mark = (parseJsonObject(accepted.stdout).data as Record<string, unknown>)
    .mark as Mark;
  assert.equal(mark.kind, "regression");
  assert.equal(mark.note, "execute throws");
  assert.equal(mark.driveAt, AT1);
  assert.deepEqual(readFixtureReport(testEnv.env, PASS_ID).marks, [mark]);

  before = readFileSync(reportPath, "utf8");
  const blank = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--regression", "--note", " "],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(blank.code, 2, blank.stdout + blank.stderr);
  assert.equal(errorOf(blank.stdout).code, "usage");
  assertReportUnchanged(testEnv, PASS_ID, before);
});

test("Story 22: maintain mark --unreachable needs a prerequisite and refuses wrong-kind options before pass lookup", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const unknownPass = "mv-20260101000000-abcdef";
  const refused = await spawnCli(
    ["maintain", "mark", "--pass", unknownPass, "--feature", "shout", "--unreachable"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(refused.code, 2, refused.stdout + refused.stderr);
  const error = errorOf(refused.stdout);
  assert.equal(error.code, "usage");
  assert.equal(error.message, "verified-unreachable needs the missing prerequisite");
  assert.equal(error.fix, "omp-verify maintain mark --help");
  const blank = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      unknownPass,
      "--feature",
      "shout",
      "--unreachable",
      "--prerequisite",
      "  ",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(blank.code, 2, blank.stdout + blank.stderr);
  assert.equal(errorOf(blank.stdout).message, "verified-unreachable needs the missing prerequisite");

  for (const args of [
    ["--unreachable", "--prerequisite", "TOKEN", "--note", "extra"],
    ["--drift", "--note", "drift", "--prerequisite", "TOKEN"],
    ["--regression", "--note", "reg", "--prerequisite", "TOKEN"],
  ]) {
    const wrongKind = await spawnCli(
      ["maintain", "mark", "--pass", unknownPass, "--feature", "shout", ...args],
      { cwd: fixture.repo, env: testEnv.env },
    );
    assert.equal(wrongKind.code, 2, wrongKind.stdout + wrongKind.stderr);
    const wrongError = errorOf(wrongKind.stdout);
    assert.equal(wrongError.code, "usage");
    assert.equal(wrongError.fix, "omp-verify maintain mark --help");
  }
});

test("Story 22: maintain mark --unreachable refuses no drive, an ok drive, changed bytes, and an omitted prerequisite", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const runFix = `omp-verify maintain run --pass ${PASS_ID} --feature shout`;
  const reportPath = writeFixtureReport(testEnv.env, reportFor(fixture));
  const before = readFileSync(reportPath, "utf8");
  const args = [
    "maintain",
    "mark",
    "--pass",
    PASS_ID,
    "--feature",
    "shout",
    "--unreachable",
    "--prerequisite",
    "YELL_TOKEN",
  ];

  const noDrive = await spawnCli(args, { cwd: fixture.repo, env: testEnv.env });
  assert.equal(noDrive.code, 1, noDrive.stdout + noDrive.stderr);
  let error = errorOf(noDrive.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "verified-unreachable needs a failed attempt of shout in this pass");
  assert.equal(error.fix, runFix);
  assertReportUnchanged(testEnv, PASS_ID, before);

  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [driveFor(fixture, testEnv)] }),
  );
  const okDrive = await spawnCli(args, { cwd: fixture.repo, env: testEnv.env });
  assert.equal(okDrive.code, 1, okDrive.stdout + okDrive.stderr);
  error = errorOf(okDrive.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "verified-unreachable needs a failed attempt of shout in this pass");
  assert.equal(error.fix, runFix);

  const staleDrive = driveFor(fixture, testEnv, {
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Go", command: ["omp-verify"], error: "boom" },
    failedCommand: { argv: ["omp-verify"], error: "boom" },
    featureSha256: "old-feature-sha",
  });
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [staleDrive] }));
  const stale = await spawnCli(args, { cwd: fixture.repo, env: testEnv.env });
  assert.equal(stale.code, 1, stale.stdout + stale.stderr);
  error = errorOf(stale.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "shout changed after its last drive");
  assert.equal(error.fix, runFix);

  const failed = driveFor(fixture, testEnv, {
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Go", command: ["omp-verify"], error: "boom" },
    failedCommand: { argv: ["omp-verify"], error: "boom" },
  });
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [failed] }));
  const omittedBytes = readFileSync(reportPath, "utf8");
  const omitted = await spawnCli(args, { cwd: fixture.repo, env: testEnv.env });
  assert.equal(omitted.code, 1, omitted.stdout + omitted.stderr);
  error = errorOf(omitted.stdout);
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "The map omits the prerequisite: that is drift");
  assert.equal(
    error.fix,
    `add the prerequisite to the Gotchas of features/shout.md, then omp-verify maintain run --pass ${PASS_ID} --feature shout`,
  );
  assertReportUnchanged(testEnv, PASS_ID, omittedBytes);
});

test("Story 22: maintain mark --unreachable accepts a failed drive and copies its route and attempted command", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const featurePath = join(fixture.featuresDir, "shout.md");
  writeFileSync(
    featurePath,
    `${readFileSync(featurePath, "utf8").trimEnd()}\n- Requires YELL_TOKEN in the environment.\n`,
  );
  commitSkill(fixture.repo, "add gotcha");
  const stepCommand = [
    "omp-verify",
    "--config",
    fixture.configPath,
    "omp",
    "tools",
    "--run",
    RUN_ID,
    "--expect-called",
    "shout",
  ];
  const failed = driveFor(fixture, testEnv, {
    ok: false,
    failedPhase: "drive",
    failedStep: {
      n: 2,
      action: "Assert tool",
      command: stepCommand,
      error: "tool was not called",
    },
    failedCommand: { argv: ["omp-verify", "--config", fixture.configPath, "doctor"], error: "different" },
  });
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [failed] }));
  const result = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      PASS_ID,
      "--feature",
      "shout",
      "--unreachable",
      "--prerequisite",
      "yell_token",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), ["mark", "passId"]);
  const mark = data.mark as Mark;
  assert.equal(mark.kind, "unreachable");
  if (mark.kind !== "unreachable") {
    assert.fail("expected unreachable mark");
  }
  assert.equal(mark.prerequisite, "yell_token");
  assert.equal(mark.driveAt, AT1);
  assert.deepEqual(mark.route, {
    phase: "drive",
    step: 2,
    command: stepCommand,
    error: "tool was not called",
  });
  assert.deepEqual(readFixtureReport(testEnv.env, PASS_ID).marks, [mark]);
});

test("Story 22: maintain mark --unreachable copies a non-drive doctor failure command from failedCommand", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const fixture = await makeSkillFixture(testEnv, "omp-extension");
  const featurePath = join(fixture.featuresDir, "shout.md");
  writeFileSync(
    featurePath,
    `${readFileSync(featurePath, "utf8").trimEnd()}\n- Requires YELL_SECRET to be set.\n`,
  );
  commitSkill(fixture.repo);
  const scenarioPath = join(SCENARIOS_DIR, "maintain-doctor-fail.json");
  const recordPath = join(dirname(testEnv.home), "fake-omp-record.jsonl");
  const run = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: fixture.repo,
    env: {
      ...testEnv.env,
      FAKE_OMP_SCENARIO: scenarioPath,
      FAKE_OMP_RECORD: recordPath,
    },
  });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  const runError = errorOf(run.stdout);
  assert.equal(runError.code, "check_failed");
  const context = errorContext(runError);
  const passId = context.passId;
  assert.equal(typeof passId, "string");
  if (typeof passId !== "string") {
    assert.fail("expected passId string");
  }
  const report = readFixtureReport(testEnv.env, passId);
  const drive = report.drives.find((entry) => entry.feature === "shout");
  assert.ok(drive !== undefined);
  assert.equal(drive.ok, false);
  assert.equal(drive.failedPhase, "doctor");
  assert.equal(drive.failedStep, null);
  assert.ok(drive.failedCommand !== null);
  assert.ok(Array.isArray(drive.failedCommand.argv));
  assert.ok(drive.failedCommand.argv.includes("doctor"), JSON.stringify(drive.failedCommand.argv));
  assert.equal(typeof drive.failedCommand.error, "string");
  assert.ok(drive.failedCommand.error.length > 0);
  assert.equal(drive.failedCommand.error, drive.doctor[0]?.detail);

  const beforeTree = snapshotTree(fixture.repo);
  const marked = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      passId,
      "--feature",
      "shout",
      "--unreachable",
      "--prerequisite",
      "YELL_SECRET",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(marked.code, 0, marked.stdout + marked.stderr);
  const mark = (parseJsonObject(marked.stdout).data as Record<string, unknown>)
    .mark as Mark;
  if (mark.kind !== "unreachable") {
    assert.fail("expected unreachable mark");
  }
  assert.deepEqual(mark.route, {
    phase: "doctor",
    step: null,
    command: drive.failedCommand.argv,
    error: drive.failedCommand.error,
  });
  assert.deepEqual(readFixtureReport(testEnv.env, passId).marks, [mark]);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 19: maintain mark refuses unknown pass, unknown feature, another repo's pass, and missing or conflicting options", async () => {
  const testEnv = ompEnv();
  const fixture = await markFixture(testEnv);
  const missingPass = await spawnCli(
    ["maintain", "mark", "--feature", "shout", "--drift", "--note", "x"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(missingPass.code, 2, missingPass.stdout + missingPass.stderr);
  assert.equal(errorOf(missingPass.stdout).code, "usage");
  assert.equal(errorOf(missingPass.stdout).fix, "omp-verify maintain mark --help");

  const missingFeature = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--drift", "--note", "x"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(missingFeature.code, 2, missingFeature.stdout + missingFeature.stderr);
  assert.equal(errorOf(missingFeature.stdout).code, "usage");

  for (const passId of ["../evil", "mv-20260101000000-abcdef"]) {
    const badPass = await spawnCli(
      ["maintain", "mark", "--pass", passId, "--feature", "shout", "--drift", "--note", "x"],
      { cwd: fixture.repo, env: testEnv.env },
    );
    assert.equal(badPass.code, 2, badPass.stdout + badPass.stderr);
    const error = errorOf(badPass.stdout);
    assert.equal(error.code, "precondition");
    assert.equal(error.fix, "omp-verify maintain run");
  }

  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [driveFor(fixture, testEnv)] }),
  );
  const reportPath = join(testEnv.home, "maintain", PASS_ID, "report.json");
  let before = readFileSync(reportPath, "utf8");
  const noKind = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--note", "x"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(noKind.code, 2, noKind.stdout + noKind.stderr);
  assert.equal(errorOf(noKind.stdout).code, "usage");
  assert.equal(errorOf(noKind.stdout).fix, "omp-verify maintain mark --help");
  const twoKinds = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      PASS_ID,
      "--feature",
      "shout",
      "--drift",
      "--regression",
      "--note",
      "x",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(twoKinds.code, 2, twoKinds.stdout + twoKinds.stderr);
  assert.equal(errorOf(twoKinds.stdout).code, "usage");
  assert.equal(errorOf(twoKinds.stdout).fix, "omp-verify maintain mark --help");
  assertReportUnchanged(testEnv, PASS_ID, before);

  const unknownFeature = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "nope", "--drift", "--note", "drift"],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(unknownFeature.code, 2, unknownFeature.stdout + unknownFeature.stderr);
  const unknownError = errorOf(unknownFeature.stdout);
  assert.equal(unknownError.code, "usage");
  assert.ok((unknownError.message as string).includes("nope"), unknownError.message as string);
  assert.ok((unknownError.message as string).includes("shout"), unknownError.message as string);
  assert.equal(
    unknownError.fix,
    `omp-verify maintain mark --pass ${PASS_ID} --feature shout --drift --note "drift"`,
  );
  assertReportUnchanged(testEnv, PASS_ID, before);

  const other = await markFixture(testEnv, "repo-other");
  const otherTree = snapshotTree(other.repo);
  const mismatch = await spawnCli(
    ["maintain", "mark", "--pass", PASS_ID, "--feature", "shout", "--drift", "--note", "x"],
    { cwd: other.repo, env: testEnv.env },
  );
  assert.equal(mismatch.code, 2, mismatch.stdout + mismatch.stderr);
  const mismatchError = errorOf(mismatch.stdout);
  assert.equal(mismatchError.code, "precondition");
  assert.ok((mismatchError.message as string).includes(PASS_ID));
  assert.equal(mismatchError.fix, "omp-verify maintain run");
  assertReportUnchanged(testEnv, PASS_ID, before);
  assert.deepEqual(snapshotTree(other.repo), otherTree);
});

test("Story 15: maintain mark --help lists its options and examples and maintain --help lists mark, outcome, run sorted", async () => {
  const testEnv = ompEnv();
  const cwd = dirname(testEnv.home);
  const result = await spawnCli(["maintain", "mark", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify maintain mark [options]");
  assert.equal(typeof data.summary, "string");
  assert.ok((data.summary as string).length > 0);
  assert.deepEqual(data.subcommands, []);
  const options = data.options as Array<Record<string, unknown>>;
  const byName = new Map(options.map((option) => [option.name as string, option]));
  for (const name of [
    "--config",
    "--help",
    "--pass",
    "--feature",
    "--drift",
    "--regression",
    "--unreachable",
    "--note",
    "--prerequisite",
  ]) {
    assert.ok(byName.has(name), `missing ${name}`);
  }
  assert.equal(byName.get("--drift")?.type, "boolean");
  assert.equal(byName.get("--regression")?.type, "boolean");
  assert.equal(byName.get("--unreachable")?.type, "boolean");
  assert.equal(byName.get("--note")?.type, "string");
  assert.equal(byName.get("--prerequisite")?.type, "string");
  assert.equal(byName.has("--dry-run"), false);
  const examples = data.examples as string[];
  assert.ok(examples.length >= 3, JSON.stringify(examples));
  assert.ok(examples.every((example) => example.startsWith("omp-verify maintain mark")));
  assert.ok(examples.some((example) => example.includes("--drift") && example.includes("--note")));
  assert.ok(
    examples.some((example) => example.includes("--regression") && example.includes("--note")),
  );
  assert.ok(
    examples.some(
      (example) =>
        example.includes("--unreachable") && example.includes("--prerequisite"),
    ),
  );

  const group = await spawnCli(["maintain", "--help"], { cwd, env: testEnv.env });
  assert.equal(group.code, 0, group.stdout + group.stderr);
  const groupData = parseJsonObject(group.stdout).data as Record<string, unknown>;
  const subcommands = groupData.subcommands as Array<Record<string, unknown>>;
  assert.deepEqual(
    subcommands.map((entry) => entry.name),
    ["mark", "outcome", "run"],
  );
});
