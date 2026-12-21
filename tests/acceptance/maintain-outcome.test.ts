import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  DriveRecord,
  Mark,
  MaintainReport,
} from "../../src/core/maintain.ts";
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
  prSection,
  readFixtureReport,
  sha256File,
  snapshotTree,
  writeFixtureReport,
  type SkillFixture,
} from "../fixtures/maintain-reports.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));
const PASS_ID = "mv-20261220233123-abcdef";
const AT1 = "2026-12-20T23:31:23.000Z";
const AT2 = "2026-12-20T23:32:23.000Z";
const RUN_ID = "ov-20261220233123-abcdef";
const DATA_KEYS = [
  "drift",
  "features",
  "outcome",
  "passId",
  "pr",
  "productChanges",
  "reasons",
  "regressions",
  "skillChanges",
  "verifiedUnreachable",
];

async function outcomeFixture(
  testEnv: OmpTestEnv,
  repoName = "repo",
): Promise<SkillFixture> {
  const fixture = await makeSkillFixture(testEnv, "omp-extension", repoName);
  commitSkill(fixture.repo);
  return fixture;
}

function addFeature(fixture: SkillFixture, id: string, gotcha: string): void {
  const content = [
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
    `- Step 1: Call ${id}`,
    "  - Command: `omp-verify omp prompt --run <run-id> -- hi`",
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    `- ${gotcha}`,
    "",
  ].join("\n");
  writeFileSync(join(fixture.featuresDir, `${id}.md`), content);
  const readmePath = join(fixture.featuresDir, "README.md");
  writeFileSync(readmePath, `${readFileSync(readmePath, "utf8").trimEnd()}\n- [${id}](${id}.md)\n`);
}

function driveFor(
  fixture: SkillFixture,
  testEnv: OmpTestEnv,
  feature: string,
  overrides: Partial<DriveRecord> = {},
): DriveRecord {
  return makeDriveRecord({
    feature,
    at: AT1,
    ok: true,
    runIds: [RUN_ID],
    evidenceDirs: [join(testEnv.home, "runs", RUN_ID, "evidence")],
    featureSha256: sha256File(join(fixture.featuresDir, `${feature}.md`)),
    configSha256: sha256File(fixture.configPath),
    ...overrides,
  });
}

function reportFor(
  fixture: SkillFixture,
  input: {
    drives?: DriveRecord[];
    marks?: Mark[];
    features?: string[];
    doctorFailures?: number;
    base?: MaintainReport["base"];
  } = {},
): MaintainReport {
  return makeReport({
    passId: PASS_ID,
    repoRoot: fixture.repo,
    configPath: fixture.configPath,
    mapDir: fixture.featuresDir,
    features: input.features ?? ["shout"],
    base: input.base ?? baseForRepo(fixture.repo),
    drives: input.drives ?? [],
    marks: input.marks ?? [],
    doctorFailures: input.doctorFailures ?? 0,
  });
}

function errorOf(stdout: string): Record<string, unknown> {
  const body = parseJsonObject(stdout);
  assert.equal(body.ok, false, stdout);
  return body.error as Record<string, unknown>;
}

test("Story 20: maintain outcome returns clean and pr null for an unchanged pass with every feature driven ok", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const drive = driveFor(fixture, testEnv, "shout");
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [drive] }));
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "maintain outcome");
  const data = body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), DATA_KEYS);
  assert.deepEqual(data, {
    passId: PASS_ID,
    outcome: "clean",
    reasons: [],
    skillChanges: [],
    productChanges: [],
    drift: [],
    regressions: [],
    verifiedUnreachable: [],
    features: [
      {
        id: "shout",
        ok: true,
        runIds: drive.runIds,
        evidenceDirs: drive.evidenceDirs,
        mark: null,
      },
    ],
    pr: null,
  });
  const stored = readFixtureReport(testEnv.env, PASS_ID);
  assert.ok(stored.outcome !== undefined);
  assert.ok(!Number.isNaN(Date.parse(stored.outcome.at)));
  assert.equal(stored.outcome.outcome, "clean");
  assert.deepEqual(stored.outcome.reasons, []);
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 21: maintain outcome reads git facts before taking the report lock", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const drive = driveFor(fixture, testEnv, "shout");
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [drive] }));
  const whichGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" });
  assert.equal(whichGit.status, 0, whichGit.stderr);
  const realGit = whichGit.stdout.trim();
  const binDir = join(dirname(testEnv.home), "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const markerPath = join(binDir, "lock-during-git");
  const lockPath = join(testEnv.home, "maintain", PASS_ID, "report.json.lock");
  const wrapperPath = join(binDir, "git");
  writeFileSync(
    wrapperPath,
    [
      "#!/bin/sh",
      `if [ -e ${JSON.stringify(lockPath)} ]; then`,
      `  echo "$*" >> ${JSON.stringify(markerPath)}`,
      "fi",
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(wrapperPath, 0o755);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: { ...testEnv.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(
    existsSync(markerPath),
    false,
    existsSync(markerPath) ? readFileSync(markerPath, "utf8") : "",
  );
});

test("Story 20: maintain outcome returns changed with a PR body naming the file, drift note, proving run, and verified-unreachable feature", async () => {
  const testEnv = ompEnv();
  const fixture = await makeSkillFixture(testEnv, "omp-extension");
  addFeature(fixture, "b", "Requires B_TOKEN to be set.");
  commitSkill(fixture.repo);
  const base = baseForRepo(fixture.repo);
  const shoutPath = join(fixture.featuresDir, "shout.md");
  writeFileSync(
    shoutPath,
    `${readFileSync(shoutPath, "utf8").trimEnd()}\n- Tool renamed to yell.\n`,
  );
  const bPath = join(fixture.featuresDir, "b.md");
  writeFileSync(
    bPath,
    `${readFileSync(bPath, "utf8").trimEnd()}\n- B_TOKEN is required.\n`,
  );
  const route = {
    phase: "drive" as const,
    step: 1,
    command: ["omp-verify", "--config", fixture.configPath, "omp", "prompt", "--run", "ov-b", "--", "hi"],
    error: "B_TOKEN missing",
  };
  const shoutDrive = driveFor(fixture, testEnv, "shout", {
    at: AT1,
    runIds: ["ov-proven-1", "ov-proven-2"],
    evidenceDirs: ["/evidence/proven-1", "/evidence/proven-2"],
  });
  const bDrive = driveFor(fixture, testEnv, "b", {
    at: AT2,
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Call b", command: route.command, error: route.error },
    failedCommand: { argv: route.command, error: route.error },
    runIds: ["ov-b"],
    evidenceDirs: ["/evidence/b"],
  });
  const driftMark: Mark = {
    feature: "shout",
    at: "2026-12-20T23:40:00.000Z",
    kind: "drift",
    note: "tool renamed to yell",
    driveAt: AT1,
  };
  const bDriftMark: Mark = {
    feature: "b",
    at: "2026-12-20T23:41:00.000Z",
    kind: "drift",
    note: "stated B_TOKEN gotcha",
    driveAt: AT2,
  };
  const unreachableMark: Mark = {
    feature: "b",
    at: "2026-12-20T23:41:30.000Z",
    kind: "unreachable",
    prerequisite: "B_TOKEN",
    route,
    driveAt: AT2,
  };
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      features: ["shout", "b"],
      base,
      drives: [shoutDrive, bDrive],
      marks: [driftMark, bDriftMark, unreachableMark],
    }),
  );
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data).sort(), DATA_KEYS);
  assert.equal(data.outcome, "changed");
  assert.deepEqual(data.reasons, []);
  assert.deepEqual(data.skillChanges, [
    ".omp/skills/verify/features/b.md",
    ".omp/skills/verify/features/shout.md",
  ]);
  assert.deepEqual(data.productChanges, []);
  assert.deepEqual(data.drift, [
    { feature: "shout", note: "tool renamed to yell" },
    { feature: "b", note: "stated B_TOKEN gotcha" },
  ]);
  assert.deepEqual(data.regressions, []);
  assert.deepEqual(data.verifiedUnreachable, [
    { feature: "b", prerequisite: "B_TOKEN", route, evidenceDirs: ["/evidence/b"] },
  ]);
  assert.deepEqual(data.features, [
    {
      id: "shout",
      ok: true,
      runIds: ["ov-proven-1", "ov-proven-2"],
      evidenceDirs: ["/evidence/proven-1", "/evidence/proven-2"],
      mark: driftMark,
    },
    {
      id: "b",
      ok: false,
      runIds: ["ov-b"],
      evidenceDirs: ["/evidence/b"],
      mark: unreachableMark,
    },
  ]);
  const pr = data.pr as Record<string, unknown>;
  assert.deepEqual(Object.keys(pr).sort(), ["body", "title"]);
  assert.equal(pr.title, `verify skill: maintain pass ${PASS_ID}`);
  const prBody = pr.body as string;
  for (const expected of [
    ".omp/skills/verify/features/shout.md",
    "tool renamed to yell",
    "ov-proven-1",
    "ov-proven-2",
    "/evidence/proven-1",
    "/evidence/proven-2",
    "b",
    "B_TOKEN",
    route.phase,
    route.error,
  ]) {
    assert.ok(prBody.includes(expected), `PR body must include ${expected}:\n${prBody}`);
  }
  const proven = prSection(prBody, "Proven changes");
  assert.ok(proven.includes("ov-proven-1"), prBody);
  assert.equal(proven.includes("ov-b"), false, prBody);
  assert.equal(proven.includes(".omp/skills/verify/features/b.md"), false, prBody);
  const attempted = prSection(prBody, "Attempted, verified unreachable");
  assert.ok(
    attempted.includes(
      "- .omp/skills/verify/features/b.md: verified-unreachable; attempted runs ov-b; evidence /evidence/b",
    ),
    prBody,
  );
  const stored = readFixtureReport(testEnv.env, PASS_ID);
  assert.equal(stored.outcome?.outcome, "changed");
  assert.deepEqual(stored.outcome?.reasons, []);
  assert.equal(sha256File(bPath), bDrive.featureSha256);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 20: maintain outcome blocks with every reason in order, exits 1, writes report.outcome, and returns full data in error.context", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const shoutPath = join(fixture.featuresDir, "shout.md");
  const originalSha = sha256File(shoutPath);
  const failed = driveFor(fixture, testEnv, "shout", {
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 2, action: "Assert tool", command: ["omp-verify"], error: "tool missing" },
    failedCommand: { argv: ["omp-verify"], error: "tool missing" },
    evidenceDirs: ["/evidence/shout"],
    featureSha256: originalSha,
  });
  const regression: Mark = {
    feature: "shout",
    at: "2026-12-20T23:40:00.000Z",
    kind: "regression",
    note: "execute throws",
    driveAt: AT1,
  };
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      drives: [failed],
      marks: [regression],
      doctorFailures: 2,
    }),
  );
  writeFileSync(
    shoutPath,
    `${readFileSync(shoutPath, "utf8").trimEnd()}\n- Extra gotcha line.\n`,
  );
  writeFileSync(join(fixture.repo, "product.txt"), "changed product\n");
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "maintain outcome");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, `Maintain pass ${PASS_ID} blocked: doctor failed twice in this pass`);
  assert.equal(error.fix, `omp-verify maintain outcome --pass ${PASS_ID}`);
  const context = error.context as Record<string, unknown>;
  assert.deepEqual(Object.keys(context).sort(), DATA_KEYS);
  assert.equal(context.outcome, "blocked");
  assert.equal(context.pr, null);
  const reasons = context.reasons as Array<Record<string, unknown>>;
  assert.deepEqual(
    reasons.map((reason) => reason.code),
    [
      "doctor",
      "regression",
      "regression-map-edited",
      "product-code",
      "stale-drive",
      "drift-unnoted",
    ],
  );
  assert.equal(reasons[0]?.message, "doctor failed twice in this pass");
  assert.equal(reasons[1]?.feature, "shout");
  assert.equal(reasons[2]?.feature, "shout");
  assert.ok((reasons[2]?.message as string).includes(".omp/skills/verify/features/shout.md"));
  assert.ok((reasons[3]?.message as string).includes("product.txt"));
  assert.equal(reasons[4]?.feature, "shout");
  assert.equal(reasons[5]?.feature, "shout");
  assert.deepEqual(context.skillChanges, [".omp/skills/verify/features/shout.md"]);
  assert.deepEqual(context.productChanges, ["product.txt"]);
  assert.deepEqual(context.regressions, [
    { feature: "shout", note: "execute throws", evidenceDirs: ["/evidence/shout"] },
  ]);
  const features = context.features as Array<Record<string, unknown>>;
  assert.equal(features.length, 1);
  assert.equal(features[0]?.ok, false);
  assert.deepEqual(features[0]?.mark, regression);
  const stored = readFixtureReport(testEnv.env, PASS_ID);
  assert.ok(stored.outcome !== undefined);
  assert.ok(!Number.isNaN(Date.parse(stored.outcome.at)));
  assert.equal(stored.outcome.outcome, "blocked");
  assert.deepEqual(stored.outcome.reasons, reasons);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 21: maintain outcome blocks product-code changes outside .omp/skills/verify/ even with every feature ok", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const drive = driveFor(fixture, testEnv, "shout");
  writeFixtureReport(testEnv.env, reportFor(fixture, { drives: [drive] }));
  writeFileSync(join(fixture.repo, "src", "extra.ts"), "export const extra = 1;\n");
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });

  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, `Maintain pass ${PASS_ID} blocked: Product files changed outside .omp/skills/verify/: src/extra.ts`);
  const context = error.context as Record<string, unknown>;
  assert.equal(context.outcome, "blocked");
  assert.deepEqual(
    (context.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["product-code"],
  );
  assert.deepEqual(context.productChanges, ["src/extra.ts"]);
  assert.deepEqual(context.skillChanges, []);
  assert.deepEqual(context.features, [
    {
      id: "shout",
      ok: true,
      runIds: drive.runIds,
      evidenceDirs: drive.evidenceDirs,
      mark: null,
    },
  ]);
  const stored = readFixtureReport(testEnv.env, PASS_ID);
  assert.equal(stored.outcome?.outcome, "blocked");
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 21: maintain outcome blocks a regression with its evidence dirs and adds regression-map-edited when its feature file is edited", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const base = baseForRepo(fixture.repo);
  const failed = driveFor(fixture, testEnv, "shout", {
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 2, action: "Assert tool", command: ["omp-verify"], error: "tool missing" },
    failedCommand: { argv: ["omp-verify"], error: "tool missing" },
    evidenceDirs: ["/evidence/shout-1", "/evidence/shout-2"],
  });
  const regression: Mark = {
    feature: "shout",
    at: "2026-12-20T23:40:00.000Z",
    kind: "regression",
    note: "execute throws",
    driveAt: AT1,
  };
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { base, drives: [failed], marks: [regression] }),
  );

  const first = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(first.code, 1, first.stdout + first.stderr);
  const firstContext = errorOf(first.stdout).context as Record<string, unknown>;
  assert.equal(firstContext.outcome, "blocked");
  assert.deepEqual(
    (firstContext.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["regression"],
  );
  const reason = (firstContext.reasons as Array<Record<string, unknown>>)[0];
  assert.equal(reason?.feature, "shout");
  assert.ok((reason?.message as string).includes("execute throws"));
  assert.ok((reason?.message as string).includes("/evidence/shout-1"));
  assert.ok((reason?.message as string).includes("/evidence/shout-2"));
  assert.deepEqual(firstContext.regressions, [
    {
      feature: "shout",
      note: "execute throws",
      evidenceDirs: ["/evidence/shout-1", "/evidence/shout-2"],
    },
  ]);
  assert.deepEqual(firstContext.skillChanges, []);

  const shoutPath = join(fixture.featuresDir, "shout.md");
  writeFileSync(
    shoutPath,
    `${readFileSync(shoutPath, "utf8").trimEnd()}\n- Edited while regression.\n`,
  );
  const editedSha = sha256File(shoutPath);
  const editedDrive = { ...failed, featureSha256: editedSha };
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      base,
      drives: [editedDrive],
      marks: [
        regression,
        {
          feature: "shout",
          at: "2026-12-20T23:41:00.000Z",
          kind: "drift",
          note: "edited map",
          driveAt: AT1,
        },
      ],
    }),
  );
  const beforeTree = snapshotTree(fixture.repo);
  const second = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(second.code, 1, second.stdout + second.stderr);
  const secondContext = errorOf(second.stdout).context as Record<string, unknown>;
  assert.deepEqual(
    (secondContext.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["regression", "regression-map-edited"],
  );
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 21: maintain outcome blocks drift-unnoted for a changed feature file without a drift mark and stale-drive after an edit", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const base = baseForRepo(fixture.repo);
  const shoutPath = join(fixture.featuresDir, "shout.md");
  const original = readFileSync(shoutPath, "utf8");
  writeFileSync(shoutPath, `${original.trimEnd()}\n- Edited and re-driven.\n`);
  const newSha = sha256File(shoutPath);
  const redriven = driveFor(fixture, testEnv, "shout");
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { base, drives: [redriven] }),
  );
  const driftUnnoted = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(driftUnnoted.code, 1, driftUnnoted.stdout + driftUnnoted.stderr);
  const driftContext = errorOf(driftUnnoted.stdout).context as Record<string, unknown>;
  assert.deepEqual(
    (driftContext.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["drift-unnoted"],
  );
  assert.equal((driftContext.reasons as Array<Record<string, unknown>>)[0]?.feature, "shout");
  assert.deepEqual(driftContext.skillChanges, [".omp/skills/verify/features/shout.md"]);

  writeFileSync(shoutPath, `${original.trimEnd()}\n- Edited after the last drive.\n`);
  const staleDrive = driveFor(fixture, testEnv, "shout", {
    ok: true,
    featureSha256: newSha,
    failedPhase: null,
    failedStep: null,
    failedCommand: null,
  });
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      base,
      drives: [staleDrive],
      marks: [
        {
          feature: "shout",
          at: "2026-12-20T23:40:00.000Z",
          kind: "drift",
          note: "noted drift",
          driveAt: AT1,
        },
      ],
    }),
  );
  const stale = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(stale.code, 1, stale.stdout + stale.stderr);
  const staleContext = errorOf(stale.stdout).context as Record<string, unknown>;
  assert.deepEqual(
    (staleContext.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["stale-drive"],
  );
  assert.equal((staleContext.reasons as Array<Record<string, unknown>>)[0]?.feature, "shout");
});

test("Story 21: maintain outcome blocks deleted feature files for regression, stale drive, and unnoted drift", async () => {
  const testEnv = ompEnv();

  const regressionFixture = await makeSkillFixture(testEnv, "omp-extension", "repo-reg");
  addFeature(regressionFixture, "gone", "Requires G_TOKEN to be set.");
  commitSkill(regressionFixture.repo);
  const regressionBase = baseForRepo(regressionFixture.repo);
  const gonePath = join(regressionFixture.featuresDir, "gone.md");
  const goneSha = sha256File(gonePath);
  const goneDrive = driveFor(regressionFixture, testEnv, "gone", {
    at: AT2,
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Call gone", command: ["omp-verify"], error: "G_TOKEN missing" },
    failedCommand: { argv: ["omp-verify"], error: "G_TOKEN missing" },
    evidenceDirs: ["/evidence/gone"],
    featureSha256: goneSha,
  });
  const regression: Mark = {
    feature: "gone",
    at: "2026-12-20T23:40:00.000Z",
    kind: "regression",
    note: "gone broke",
    driveAt: AT2,
  };
  writeFixtureReport(
    testEnv.env,
    reportFor(regressionFixture, {
      features: ["shout", "gone"],
      base: regressionBase,
      drives: [driveFor(regressionFixture, testEnv, "shout", { at: AT1 }), goneDrive],
      marks: [
        regression,
        {
          feature: "gone",
          at: "2026-12-20T23:41:00.000Z",
          kind: "drift",
          note: "edited gone",
          driveAt: AT2,
        },
      ],
    }),
  );
  unlinkSync(gonePath);
  const regressionReadme = join(regressionFixture.featuresDir, "README.md");
  writeFileSync(
    regressionReadme,
    readFileSync(regressionReadme, "utf8")
      .split("\n")
      .filter((line) => !line.includes("(gone.md)"))
      .join("\n"),
  );
  const regressionResult = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: regressionFixture.repo,
    env: testEnv.env,
  });
  assert.equal(regressionResult.code, 1, regressionResult.stdout + regressionResult.stderr);
  const regressionContext = errorOf(regressionResult.stdout).context as Record<string, unknown>;
  assert.equal(regressionContext.outcome, "blocked");
  assert.deepEqual(
    (regressionContext.reasons as Array<Record<string, unknown>>).map((reason) => ({
      code: reason.code,
      feature: reason.feature ?? null,
    })),
    [
      { code: "regression", feature: "gone" },
      { code: "regression-map-edited", feature: "gone" },
      { code: "stale-drive", feature: "gone" },
    ],
  );
  assert.deepEqual(regressionContext.regressions, [
    { feature: "gone", note: "gone broke", evidenceDirs: ["/evidence/gone"] },
  ]);

  const driveDeletedCase = async (
    repoName: string,
    withDrift: boolean,
  ): Promise<Array<{ code: string; feature: string | null }>> => {
    const fixture = await makeSkillFixture(testEnv, "omp-extension", repoName);
    addFeature(fixture, "b", "Gotcha for b.");
    commitSkill(fixture.repo);
    const base = baseForRepo(fixture.repo);
    const shoutDrive = driveFor(fixture, testEnv, "shout", { at: AT1 });
    const bDrive = driveFor(fixture, testEnv, "b", { at: AT2 });
    const marks: Mark[] = withDrift
      ? [
          {
            feature: "b",
            at: "2026-12-20T23:42:00.000Z",
            kind: "drift",
            note: "noted b",
            driveAt: AT2,
          },
        ]
      : [];
    writeFixtureReport(
      testEnv.env,
      reportFor(fixture, {
        features: ["shout", "b"],
        base,
        drives: [shoutDrive, bDrive],
        marks,
      }),
    );
    const bPath = join(fixture.featuresDir, "b.md");
    unlinkSync(bPath);
    const readmePath = join(fixture.featuresDir, "README.md");
    writeFileSync(
      readmePath,
      readFileSync(readmePath, "utf8")
        .split("\n")
        .filter((line) => !line.includes("(b.md)"))
        .join("\n"),
    );
    const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
      cwd: fixture.repo,
      env: testEnv.env,
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const context = errorOf(result.stdout).context as Record<string, unknown>;
    assert.equal(context.outcome, "blocked");
    return (context.reasons as Array<Record<string, unknown>>).map((reason) => ({
      code: reason.code as string,
      feature: (reason.feature as string | undefined) ?? null,
    }));
  };

  assert.deepEqual(await driveDeletedCase("repo-stale", true), [
    { code: "stale-drive", feature: "b" },
  ]);
  assert.deepEqual(await driveDeletedCase("repo-nodrift", false), [
    { code: "stale-drive", feature: "b" },
    { code: "drift-unnoted", feature: "b" },
  ]);
});

test("Story 21: maintain outcome blocks a deleted undriven drift-marked feature as not-driven", async () => {
  const testEnv = ompEnv();
  const fixture = await makeSkillFixture(testEnv, "omp-extension");
  addFeature(fixture, "gone", "Gotcha for gone.");
  commitSkill(fixture.repo);
  const base = baseForRepo(fixture.repo);
  const gonePath = join(fixture.featuresDir, "gone.md");
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      features: ["shout", "gone"],
      base,
      drives: [driveFor(fixture, testEnv, "shout", { at: AT1 })],
      marks: [
        {
          feature: "gone",
          at: "2026-12-20T23:42:00.000Z",
          kind: "drift",
          note: "noted gone",
          driveAt: null,
        },
      ],
    }),
  );
  unlinkSync(gonePath);
  const readmePath = join(fixture.featuresDir, "README.md");
  writeFileSync(
    readmePath,
    readFileSync(readmePath, "utf8")
      .split("\n")
      .filter((line) => !line.includes("(gone.md)"))
      .join("\n"),
  );
  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const context = errorOf(result.stdout).context as Record<string, unknown>;
  assert.equal(context.outcome, "blocked");
  assert.equal(context.pr, null);
  assert.deepEqual(context.reasons, [
    { code: "not-driven", feature: "gone", message: "Feature gone was not driven in this pass" },
  ]);
});

test("Story 22: maintain outcome does not block on verified-unreachable and lists it for a clean outcome and a stale mark blocks as unresolved", async () => {
  const testEnv = ompEnv();
  const fixture = await makeSkillFixture(testEnv, "omp-extension");
  addFeature(fixture, "b", "Requires B_TOKEN to be set.");
  commitSkill(fixture.repo);
  const route = {
    phase: "drive" as const,
    step: 1,
    command: ["omp-verify", "--config", fixture.configPath, "omp", "prompt", "--run", "ov-b", "--", "hi"],
    error: "B_TOKEN missing",
  };
  const shoutDrive = driveFor(fixture, testEnv, "shout", { at: AT1 });
  const bDrive = driveFor(fixture, testEnv, "b", {
    at: AT2,
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Call b", command: route.command, error: route.error },
    failedCommand: { argv: route.command, error: route.error },
    runIds: ["ov-b"],
    evidenceDirs: ["/evidence/b"],
  });
  const unreachableMark: Mark = {
    feature: "b",
    at: "2026-12-20T23:40:00.000Z",
    kind: "unreachable",
    prerequisite: "B_TOKEN",
    route,
    driveAt: AT2,
  };
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      features: ["shout", "b"],
      drives: [shoutDrive, bDrive],
      marks: [unreachableMark],
    }),
  );
  const clean = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  const cleanData = parseJsonObject(clean.stdout).data as Record<string, unknown>;
  assert.equal(cleanData.outcome, "clean");
  assert.deepEqual(cleanData.reasons, []);
  assert.deepEqual(cleanData.verifiedUnreachable, [
    { feature: "b", prerequisite: "B_TOKEN", route, evidenceDirs: ["/evidence/b"] },
  ]);
  assert.deepEqual(cleanData.pr, null);

  const laterFailed = driveFor(fixture, testEnv, "b", {
    at: "2026-12-20T23:50:00.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Call b", command: route.command, error: "again" },
    failedCommand: { argv: route.command, error: "again" },
    runIds: ["ov-b2"],
    evidenceDirs: ["/evidence/b2"],
  });
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, {
      features: ["shout", "b"],
      drives: [shoutDrive, bDrive, laterFailed],
      marks: [unreachableMark],
    }),
  );
  const stale = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(stale.code, 1, stale.stdout + stale.stderr);
  const staleContext = errorOf(stale.stdout).context as Record<string, unknown>;
  assert.equal(staleContext.outcome, "blocked");
  assert.deepEqual(
    (staleContext.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["unresolved"],
  );
  assert.equal((staleContext.reasons as Array<Record<string, unknown>>)[0]?.feature, "b");
  assert.deepEqual(staleContext.verifiedUnreachable, []);
  const bFeature = (staleContext.features as Array<Record<string, unknown>>).find(
    (entry) => entry.id === "b",
  );
  assert.equal(bFeature?.mark, null);
  assert.equal(bFeature?.ok, false);
});

test("Story 20: maintain run, maintain mark --regression, then maintain outcome blocks end to end", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const fixture = await outcomeFixture(testEnv);
  const scenario = join(SCENARIOS_DIR, "proof-tool-missing.json");
  const recordPath = join(dirname(testEnv.home), "fake-omp-record.jsonl");
  const env = {
    ...testEnv.env,
    FAKE_OMP_SCENARIO: scenario,
    FAKE_OMP_RECORD: recordPath,
  };

  const run = await spawnCli(["maintain", "run", "--omp-bin", FAKE_OMP_BIN], {
    cwd: fixture.repo,
    env,
  });
  assert.equal(run.code, 1, run.stdout + run.stderr);
  const runError = errorOf(run.stdout);
  assert.equal(runError.code, "check_failed");
  const runContext = errorContext(runError);
  const passId = runContext.passId;
  assert.equal(typeof passId, "string");
  if (typeof passId !== "string") {
    assert.fail("expected passId string");
  }
  const reportAfterRun = readFixtureReport(testEnv.env, passId);
  const failedDrive = reportAfterRun.drives.find((drive) => drive.feature === "shout");
  assert.ok(failedDrive !== undefined && !failedDrive.ok);
  assert.equal(failedDrive.evidenceDirs.length > 0, true);
  const beforeTree = snapshotTree(fixture.repo);

  const marked = await spawnCli(
    [
      "maintain",
      "mark",
      "--pass",
      passId,
      "--feature",
      "shout",
      "--regression",
      "--note",
      "product broke",
    ],
    { cwd: fixture.repo, env: testEnv.env },
  );
  assert.equal(marked.code, 0, marked.stdout + marked.stderr);
  const outcome = await spawnCli(["maintain", "outcome", "--pass", passId], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(outcome.code, 1, outcome.stdout + outcome.stderr);
  const outcomeError = errorOf(outcome.stdout);
  assert.equal(outcomeError.code, "check_failed");
  assert.equal(outcomeError.fix, `omp-verify maintain outcome --pass ${passId}`);
  const context = outcomeError.context as Record<string, unknown>;
  assert.equal(context.outcome, "blocked");
  assert.deepEqual(
    (context.reasons as Array<Record<string, unknown>>).map((reason) => reason.code),
    ["regression"],
  );
  assert.equal((context.reasons as Array<Record<string, unknown>>)[0]?.feature, "shout");
  assert.deepEqual(context.regressions, [
    { feature: "shout", note: "product broke", evidenceDirs: failedDrive.evidenceDirs },
  ]);
  const features = context.features as Array<Record<string, unknown>>;
  assert.equal(features[0]?.id, "shout");
  assert.equal(features[0]?.ok, false);
  assert.equal((features[0]?.mark as Record<string, unknown> | null)?.kind, "regression");
  const stored = readFixtureReport(testEnv.env, passId);
  assert.equal(stored.outcome?.outcome, "blocked");
  assert.deepEqual(stored.outcome?.reasons, context.reasons);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 19: maintain outcome refuses git read errors with a precondition naming the command and fix", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  const drive = driveFor(fixture, testEnv, "shout");
  const reportPath = writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [drive] }),
  );
  writeFileSync(join(fixture.repo, ".git", "index"), "corrupt index\n");
  const reportBytes = readFileSync(reportPath, "utf8");
  const beforeTree = snapshotTree(fixture.repo);

  const result = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const error = errorOf(result.stdout);
  assert.equal(error.code, "precondition");
  const message = error.message as string;
  assert.ok(message.includes("git diff"), message);
  assert.ok(message.includes("fatal: .git/index"), message);
  assert.ok(message.includes("128"), message);
  assert.equal(
    error.fix,
    `fix the git error above, then omp-verify maintain outcome --pass ${PASS_ID}`,
  );
  assert.equal(readFileSync(reportPath, "utf8"), reportBytes);
  assert.deepEqual(snapshotTree(fixture.repo), beforeTree);
});

test("Story 19: maintain outcome refuses a missing pass and another repo's pass, and maintain outcome --help lists its options and examples", async () => {
  const testEnv = ompEnv();
  const fixture = await outcomeFixture(testEnv);
  writeFixtureReport(
    testEnv.env,
    reportFor(fixture, { drives: [driveFor(fixture, testEnv, "shout")] }),
  );
  const reportPath = join(testEnv.home, "maintain", PASS_ID, "report.json");
  const reportBytes = readFileSync(reportPath, "utf8");

  const missingPassOption = await spawnCli(["maintain", "outcome"], {
    cwd: fixture.repo,
    env: testEnv.env,
  });
  assert.equal(missingPassOption.code, 2, missingPassOption.stdout + missingPassOption.stderr);
  const missingOptionError = errorOf(missingPassOption.stdout);
  assert.equal(missingOptionError.code, "usage");
  assert.equal(missingOptionError.fix, "omp-verify maintain outcome --help");

  for (const passId of ["../evil", "mv-20260101000000-abcdef"]) {
    const badPass = await spawnCli(["maintain", "outcome", "--pass", passId], {
      cwd: fixture.repo,
      env: testEnv.env,
    });
    assert.equal(badPass.code, 2, badPass.stdout + badPass.stderr);
    const error = errorOf(badPass.stdout);
    assert.equal(error.code, "precondition");
    assert.equal(error.fix, "omp-verify maintain run");
  }

  const other = await outcomeFixture(testEnv, "repo-other");
  const otherTree = snapshotTree(other.repo);
  const mismatch = await spawnCli(["maintain", "outcome", "--pass", PASS_ID], {
    cwd: other.repo,
    env: testEnv.env,
  });
  assert.equal(mismatch.code, 2, mismatch.stdout + mismatch.stderr);
  const mismatchError = errorOf(mismatch.stdout);
  assert.equal(mismatchError.code, "precondition");
  assert.ok((mismatchError.message as string).includes(PASS_ID));
  assert.equal(mismatchError.fix, "omp-verify maintain run");
  assert.equal(readFileSync(reportPath, "utf8"), reportBytes);
  assert.deepEqual(snapshotTree(other.repo), otherTree);

  const help = await spawnCli(["maintain", "outcome", "--help"], {
    cwd: dirname(testEnv.home),
    env: testEnv.env,
  });
  assert.equal(help.code, 0, help.stdout + help.stderr);
  const body = parseJsonObject(help.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify maintain outcome [options]");
  assert.equal(typeof data.summary, "string");
  assert.ok((data.summary as string).length > 0);
  assert.deepEqual(data.subcommands, []);
  const options = data.options as Array<Record<string, unknown>>;
  const names = options.map((option) => option.name);
  for (const expected of ["--config", "--help", "--pass"]) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }
  assert.equal(names.includes("--dry-run"), false);
  const examples = data.examples as string[];
  assert.ok(examples.length >= 1, JSON.stringify(examples));
  assert.ok(examples.every((example) => example.startsWith("omp-verify maintain outcome")));
});
