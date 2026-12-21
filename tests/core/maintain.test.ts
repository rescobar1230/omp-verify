import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { RepoConfig } from "../../src/core/config.ts";
import type { SurfaceKind } from "../../src/core/detect.ts";
import { VerifyError } from "../../src/core/errors.ts";
import { parseFeatureFile, type FeatureFile } from "../../src/core/feature-map.ts";
import {
  checkMark,
  currentMarks,
  decideOutcome,
  isValidPassId,
  newPassId,
  phasesAfterFailedDrive,
  planMaintain,
  renderPrBody,
  type DriveRecord,
  type MaintainReport,
  type Mark,
  type UnreachableRoute,
} from "../../src/core/maintain.ts";
import type { PlannedPhase } from "../../src/core/proof.ts";
import {
  createReport,
  maintainReportPath,
} from "../../src/drivers/repo/maintain-store.ts";
import { withTempDir } from "../helpers.ts";
import {
  makeDriveRecord,
  makeReport,
  prSection,
} from "../fixtures/maintain-reports.ts";

const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--config",
  "--feature",
  "--pass",
  "--omp-bin",
  "--step-timeout",
  "--run",
  "--expect-exit",
  "--timeout",
  "--seed",
  "--env",
  "--pass-env",
]);

function featureFor(id: string, commands: string[]): FeatureFile {
  const lines = [
    `# ${id}`,
    "",
    "Summary line",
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
  ];
  commands.forEach((command, index) => {
    lines.push(
      `- Step ${index + 1}: Run ${index + 1}`,
      `  - Command: \`${command}\``,
      "  - Result: exit 0",
    );
  });
  lines.push("", "## Gotchas", "", "- none", "");
  const parsed = parseFeatureFile(`${id}.md`, lines.join("\n"));
  assert.deepEqual(parsed.problems, []);
  return parsed;
}

function configFor(surface: SurfaceKind): RepoConfig {
  return {
    driver: { name: "omp-verify", version: "0.1.0" },
    surface,
    launch: { extensions: [], skills: [], maxCostUsd: 0.5, maxTimeSec: 600 },
    proven: null,
  };
}

test("Rule: planMaintain plans every feature in index order with launch, doctor, steps, stop, cleanup, evidence", () => {
  const features = [
    featureFor("beta", [
      "omp-verify omp prompt --run <run-id> -- hi",
      "omp-verify omp tools --run <run-id> --expect-called shout",
    ]),
    featureFor("alpha", ["omp-verify omp prompt --run <run-id> -- hi"]),
  ];
  const planned = planMaintain({
    config: configFor("omp-extension"),
    features,
    selected: null,
    ompBin: "/fake/omp",
    valueOptions: VALUE_OPTIONS,
  });
  assert.deepEqual(
    planned.map((entry) => entry.feature),
    ["beta", "alpha"],
  );
  assert.deepEqual(
    planned[0]?.phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
  );
  assert.deepEqual(planned[0]?.phases[0]?.argv, [
    "omp-verify",
    "omp",
    "launch",
    "--omp-bin",
    "/fake/omp",
  ]);
  assert.deepEqual(planned[0]?.phases[1]?.argv, [
    "omp-verify",
    "doctor",
    "--run",
    "<run-id>",
    "--omp-bin",
    "/fake/omp",
  ]);
  assert.deepEqual(
    planned[1]?.phases.map((phase) => phase.phase),
    ["launch", "doctor", "drive", "stop", "cleanup", "evidence"],
  );
});

test("Rule: planMaintain filters selected features while keeping index order and CLI phases have no launch or stop", () => {
  const features = [
    featureFor("a", ["omp-verify cli run --expect-exit 0 -- node <repo>/x.js --help"]),
    featureFor("b", ["omp-verify cli run --expect-exit 0 -- node <repo>/x.js --help"]),
    featureFor("c", ["omp-verify cli run --expect-exit 0 -- node <repo>/x.js --help"]),
  ];
  const selected = planMaintain({
    config: configFor("node-cli"),
    features,
    selected: ["c", "a"],
    ompBin: "/fake/omp",
    valueOptions: VALUE_OPTIONS,
  });
  assert.deepEqual(
    selected.map((entry) => entry.feature),
    ["a", "c"],
  );
  assert.deepEqual(
    selected[0]?.phases.map((phase) => phase.phase),
    ["doctor", "drive", "cleanup", "evidence"],
  );
  assert.ok(
    selected.every((entry) => entry.phases.every((phase) => !phase.argv.includes("--omp-bin"))),
  );
  const all = planMaintain({
    config: configFor("node-cli"),
    features,
    selected: null,
    ompBin: null,
    valueOptions: VALUE_OPTIONS,
  });
  assert.deepEqual(
    all.map((entry) => entry.feature),
    ["a", "b", "c"],
  );
});

test("Rule: planMaintain refuses lifecycle steps with the proof-run message", () => {
  const bad = featureFor("bad", ["omp-verify cleanup --run <run-id>"]);
  const good = featureFor("good", ["omp-verify omp prompt --run <run-id> -- hi"]);
  const line = bad.steps[0]?.line;
  assert.equal(typeof line, "number");
  for (const selected of [null, ["good"]]) {
    assert.throws(
      () =>
        planMaintain({
          config: configFor("omp-extension"),
          features: [bad, good],
          selected,
          ompBin: null,
          valueOptions: VALUE_OPTIONS,
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes(`bad.md:${line}`), error.message);
        assert.equal(
          error.fix,
          "remove the lifecycle step; proof run launches, stops and cleans up itself",
        );
        return true;
      },
    );
  }
});

test("Rule: phasesAfterFailedDrive inserts every doctor template only after a failed drive", () => {
  const planned: PlannedPhase[] = [
    { phase: "launch", argv: ["omp-verify", "omp", "launch"], label: "launch", runScoped: false },
    { phase: "doctor", argv: ["omp-verify", "doctor", "--run", "<run-id>"], label: "doctor", runScoped: true },
    { phase: "drive", argv: ["omp-verify", "omp", "prompt", "--run", "<run-id>", "--", "hi"], label: "Step 1: go", runScoped: true },
    { phase: "doctor", argv: ["omp-verify", "doctor", "--run", "<run-id>", "--check"], label: "doctor 2", runScoped: true },
    { phase: "stop", argv: ["omp-verify", "omp", "stop", "--run", "<run-id>"], label: "stop", runScoped: true },
  ];
  const afterDrive = phasesAfterFailedDrive(planned, "drive");
  assert.deepEqual(
    afterDrive.map((phase) => phase.label),
    ["doctor", "doctor 2"],
  );
  assert.ok(afterDrive.every((phase) => phase.phase === "doctor"));
  for (const phase of ["launch", "doctor", "stop", "cleanup", "evidence"] as const) {
    assert.deepEqual(phasesAfterFailedDrive(planned, phase), []);
  }
});

function withRuleEnv(run: (env: NodeJS.ProcessEnv, dir: string) => void): void {
  const previousHome = process.env.OMP_VERIFY_HOME;
  const previousProfiles = process.env.OMP_VERIFY_PROFILES_DIR;
  try {
    withTempDir((dir) => {
      const env = {
        ...process.env,
        OMP_VERIFY_HOME: join(dir, "home"),
        OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
      };
      process.env.OMP_VERIFY_HOME = env.OMP_VERIFY_HOME;
      process.env.OMP_VERIFY_PROFILES_DIR = env.OMP_VERIFY_PROFILES_DIR;
      run(env, dir);
    });
  } finally {
    if (previousHome === undefined) {
      delete process.env.OMP_VERIFY_HOME;
    } else {
      process.env.OMP_VERIFY_HOME = previousHome;
    }
    if (previousProfiles === undefined) {
      delete process.env.OMP_VERIFY_PROFILES_DIR;
    } else {
      process.env.OMP_VERIFY_PROFILES_DIR = previousProfiles;
    }
  }
}

function ruleTest(
  name: string,
  run: (env: NodeJS.ProcessEnv, dir: string) => void,
): void {
  test(name, () => {
    withRuleEnv(run);
  });
}

ruleTest("Rule: createReport refuses a pre-existing pass directory and leaves its contents byte-identical", (env, dir) => {
  const passId = "mv-20261220233123-abcdef";
    const report: MaintainReport = {
      passId,
      createdAt: "2026-12-20T23:31:23.000Z",
      driverVersion: "0.1.0",
      repoRoot: join(dir, "repo"),
      configPath: join(dir, "repo", ".omp", "skills", "verify", "config.json"),
      mapDir: join(dir, "repo", ".omp", "skills", "verify", "features"),
      base: { head: "0".repeat(40), skillFiles: {} },
      features: [],
      drives: [],
      doctorFailures: 0,
      marks: [],
    };
    const reportPath = maintainReportPath(env, passId);
    const passDir = dirname(reportPath);
    mkdirSync(passDir, { recursive: true });
    const sentinelPath = join(passDir, "keep.txt");
    writeFileSync(sentinelPath, "keep these bytes\n");
    const sentinelBytes = readFileSync(sentinelPath);
    const beforeEntries = readdirSync(passDir).sort();
    assert.throws(
      () => createReport(env, report),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.equal(error.message, `Maintain report already exists for pass ${passId}`);
        assert.equal(error.fix, `omp-verify maintain run --pass ${passId}`);
        return true;
      },
    );
    assert.equal(existsSync(reportPath), false);
    assert.deepEqual(readdirSync(passDir).sort(), beforeEntries);
    assert.deepEqual(readFileSync(sentinelPath), sentinelBytes);
});

function markFeature(
  id: string,
  preconditions: string[] = ["none"],
  gotchas: string[] = ["none"],
): FeatureFile {
  const lines = [
    `# ${id}`,
    "",
    "Summary line",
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
    ...preconditions.map((entry) => `  - ${entry}`),
    "- Step 1: Run the feature",
    `  - Command: \`omp-verify cli run -- node <repo>/x.js\``,
    "  - Result: exit 0",
    "",
    "## Gotchas",
    "",
    ...gotchas.map((entry) => `- ${entry}`),
    "",
  ];
  const parsed = parseFeatureFile(`${id}.md`, lines.join("\n"));
  assert.deepEqual(parsed.problems, []);
  return parsed;
}

function reportForMarks(input: {
  drives?: DriveRecord[];
  marks?: Mark[];
  features?: string[];
  doctorFailures?: number;
}): MaintainReport {
  return makeReport({
    passId: PASS_ID,
    repoRoot: "/repo",
    configPath: "/repo/.omp/skills/verify/config.json",
    mapDir: "/repo/.omp/skills/verify/features",
    features: input.features ?? ["shout"],
    drives: input.drives ?? [],
    marks: input.marks ?? [],
    doctorFailures: input.doctorFailures ?? 0,
  });
}

const PASS_ID = "mv-20261220233123-abcdef";
const CONFIG_SHA = "config-sha";
const FEATURE_SHA = "feature-sha";

ruleTest("Rule: currentMarks keeps drift marks and makes regression and unreachable marks stale after a later drive", () => {
  const route: UnreachableRoute = {
    phase: "drive",
    step: 1,
    command: ["omp-verify", "--config", "/c", "cli", "run", "--", "node", "x.js"],
    error: "failed",
  };
  const report = reportForMarks({
    features: ["shout", "other"],
    drives: [
      makeDriveRecord({
        feature: "shout",
        at: "2026-12-20T23:31:23.000Z",
        ok: false,
        featureSha256: FEATURE_SHA,
        configSha256: CONFIG_SHA,
      }),
      makeDriveRecord({
        feature: "shout",
        at: "2026-12-20T23:40:00.000Z",
        ok: true,
        featureSha256: FEATURE_SHA,
        configSha256: CONFIG_SHA,
      }),
    ],
    marks: [
      { feature: "shout", at: "m1", kind: "drift", note: "fixed", driveAt: "2026-12-20T23:31:23.000Z" },
      { feature: "shout", at: "m2", kind: "regression", note: "old", driveAt: "2026-12-20T23:31:23.000Z" },
      { feature: "shout", at: "m3", kind: "unreachable", prerequisite: "P", route, driveAt: "2026-12-20T23:31:23.000Z" },
      { feature: "shout", at: "m4", kind: "regression", note: "new", driveAt: "2026-12-20T23:40:00.000Z" },
      { feature: "other", at: "m5", kind: "drift", note: "other drift", driveAt: null },
      { feature: "other", at: "m6", kind: "regression", note: "stale other", driveAt: "2026-12-20T23:31:23.000Z" },
    ],
  });
  assert.deepEqual(
    currentMarks(report, "shout").map((mark) => `${mark.at}:${mark.kind}`),
    ["m1:drift", "m4:regression"],
  );
  assert.deepEqual(
    currentMarks(report, "other").map((mark) => `${mark.at}:${mark.kind}`),
    ["m5:drift"],
  );
});

ruleTest("Rule: checkMark records drift with the latest driveAt or null and refuses a blank note", () => {
  const file = markFeature("shout");
  const feature = { id: "shout", file, sha256: FEATURE_SHA };
  const withDrive = reportForMarks({
    drives: [
      makeDriveRecord({
        feature: "shout",
        at: "2026-12-20T23:31:23.000Z",
        ok: false,
        featureSha256: FEATURE_SHA,
        configSha256: CONFIG_SHA,
      }),
    ],
  });
  const marked = checkMark({
    report: withDrive,
    feature,
    configSha256: CONFIG_SHA,
    request: { kind: "drift", note: "tool renamed to yell" },
    now: "2026-12-20T23:50:00.000Z",
  });
  assert.deepEqual(marked, {
    feature: "shout",
    at: "2026-12-20T23:50:00.000Z",
    kind: "drift",
    note: "tool renamed to yell",
    driveAt: "2026-12-20T23:31:23.000Z",
  });
  const withoutDrive = checkMark({
    report: reportForMarks({}),
    feature,
    configSha256: CONFIG_SHA,
    request: { kind: "drift", note: "map fix" },
    now: "2026-12-20T23:50:00.000Z",
  });
  assert.deepEqual(withoutDrive, {
    feature: "shout",
    at: "2026-12-20T23:50:00.000Z",
    kind: "drift",
    note: "map fix",
    driveAt: null,
  });
  assert.throws(
    () =>
      checkMark({
        report: withDrive,
        feature,
        configSha256: CONFIG_SHA,
        request: { kind: "drift", note: "   " },
        now: "2026-12-20T23:50:00.000Z",
      }),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "usage");
      assert.equal(error.fix, "omp-verify maintain mark --help");
      return true;
    },
  );
});

ruleTest("Rule: checkMark regression needs a failed latest drive and copies its driveAt", () => {
  const file = markFeature("shout");
  const feature = { id: "shout", file, sha256: FEATURE_SHA };
  const fix = `omp-verify maintain run --pass ${PASS_ID} --feature shout`;
  for (const drives of [
    [],
    [
      makeDriveRecord({
        feature: "shout",
        at: "2026-12-20T23:31:23.000Z",
        ok: true,
        featureSha256: FEATURE_SHA,
        configSha256: CONFIG_SHA,
      }),
    ],
  ]) {
    assert.throws(
      () =>
        checkMark({
          report: reportForMarks({ drives }),
          feature,
          configSha256: CONFIG_SHA,
          request: { kind: "regression", note: "execute throws" },
          now: "2026-12-20T23:50:00.000Z",
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "check_failed");
        assert.equal(error.message, "A regression needs a failed drive of shout in this pass");
        assert.equal(error.fix, fix);
        return true;
      },
    );
  }
  const failed = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:31:23.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 2, action: "Assert tool", command: ["omp-verify", "--config", "/c", "omp", "tools"], error: "tool missing" },
    failedCommand: { argv: ["omp-verify", "--config", "/c", "omp", "tools"], error: "tool missing" },
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const marked = checkMark({
    report: reportForMarks({ drives: [failed] }),
    feature,
    configSha256: CONFIG_SHA,
    request: { kind: "regression", note: "execute throws" },
    now: "2026-12-20T23:50:00.000Z",
  });
  assert.deepEqual(marked, {
    feature: "shout",
    at: "2026-12-20T23:50:00.000Z",
    kind: "regression",
    note: "execute throws",
    driveAt: "2026-12-20T23:31:23.000Z",
  });
  assert.throws(
    () =>
      checkMark({
        report: reportForMarks({ drives: [failed] }),
        feature,
        configSha256: CONFIG_SHA,
        request: { kind: "regression", note: " " },
        now: "2026-12-20T23:50:00.000Z",
      }),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "usage");
      assert.equal(error.fix, "omp-verify maintain mark --help");
      return true;
    },
  );
});

ruleTest("Rule: checkMark unreachable refuses missing prerequisite, no failed drive, changed bytes, and an omitted prerequisite", () => {
  const runFix = `omp-verify maintain run --pass ${PASS_ID} --feature shout`;
  const file = markFeature("shout", ["none"], ["Requires YELL_TOKEN to be set."]);
  const feature = { id: "shout", file, sha256: FEATURE_SHA };
  const request = { kind: "unreachable" as const, prerequisite: "YELL_TOKEN" };
  assert.throws(
    () =>
      checkMark({
        report: reportForMarks({}),
        feature,
        configSha256: CONFIG_SHA,
        request: { kind: "unreachable", prerequisite: "  " },
        now: "2026-12-20T23:50:00.000Z",
      }),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "usage");
      assert.equal(error.message, "verified-unreachable needs the missing prerequisite");
      assert.equal(error.fix, "omp-verify maintain mark --help");
      return true;
    },
  );
  for (const drives of [
    [],
    [
      makeDriveRecord({
        feature: "shout",
        at: "2026-12-20T23:31:23.000Z",
        ok: true,
        featureSha256: FEATURE_SHA,
        configSha256: CONFIG_SHA,
      }),
    ],
  ]) {
    assert.throws(
      () =>
        checkMark({
          report: reportForMarks({ drives }),
          feature,
          configSha256: CONFIG_SHA,
          request,
          now: "2026-12-20T23:50:00.000Z",
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "check_failed");
        assert.equal(
          error.message,
          "verified-unreachable needs a failed attempt of shout in this pass",
        );
        assert.equal(error.fix, runFix);
        return true;
      },
    );
  }
  const failed = (featureSha: string, configSha: string): DriveRecord =>
    makeDriveRecord({
      feature: "shout",
      at: "2026-12-20T23:31:23.000Z",
      ok: false,
      failedPhase: "drive",
      failedStep: { n: 1, action: "Go", command: ["omp-verify", "--config", "/c", "omp", "prompt"], error: "boom" },
      failedCommand: { argv: ["omp-verify", "--config", "/c", "omp", "prompt"], error: "boom" },
      featureSha256: featureSha,
      configSha256: configSha,
    });
  for (const [featureSha, configSha] of [
    ["old-feature-sha", CONFIG_SHA],
    [FEATURE_SHA, "old-config-sha"],
  ] as const) {
    assert.throws(
      () =>
        checkMark({
          report: reportForMarks({ drives: [failed(featureSha, configSha)] }),
          feature,
          configSha256: CONFIG_SHA,
          request,
          now: "2026-12-20T23:50:00.000Z",
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "check_failed");
        assert.equal(error.message, "shout changed after its last drive");
        assert.equal(error.fix, runFix);
        return true;
      },
    );
  }
  const omittedFile = markFeature("shout", ["none"], ["Something else."]);
  const omittedFeature = { id: "shout", file: omittedFile, sha256: FEATURE_SHA };
  assert.throws(
    () =>
      checkMark({
        report: reportForMarks({ drives: [failed(FEATURE_SHA, CONFIG_SHA)] }),
        feature: omittedFeature,
        configSha256: CONFIG_SHA,
        request,
        now: "2026-12-20T23:50:00.000Z",
      }),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "check_failed");
      assert.equal(error.message, "The map omits the prerequisite: that is drift");
      assert.equal(
        error.fix,
        `add the prerequisite to the Gotchas of features/shout.md, then omp-verify maintain run --pass ${PASS_ID} --feature shout`,
      );
      return true;
    },
  );
});

ruleTest("Rule: checkMark unreachable accepts prerequisite text from Preconditions or Gotchas and copies the route from the failed drive", () => {
  const stepCommand = ["omp-verify", "--config", "/c", "omp", "tools", "--run", "ov-1"];
  const file = markFeature("shout", ["Requires YELL_TOKEN to be set."], ["Missing the helper binary."]);
  const feature = { id: "shout", file, sha256: FEATURE_SHA };
  const driveFailure = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:31:23.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 2, action: "Assert tool", command: stepCommand, error: "tool missing" },
    failedCommand: { argv: ["omp-verify", "--config", "/c", "doctor"], error: "different" },
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const marked = checkMark({
    report: reportForMarks({ drives: [driveFailure] }),
    feature,
    configSha256: CONFIG_SHA,
    request: { kind: "unreachable", prerequisite: "yell_token" },
    now: "2026-12-20T23:50:00.000Z",
  });
  assert.deepEqual(marked, {
    feature: "shout",
    at: "2026-12-20T23:50:00.000Z",
    kind: "unreachable",
    prerequisite: "yell_token",
    route: {
      phase: "drive",
      step: 2,
      command: stepCommand,
      error: "tool missing",
    },
    driveAt: "2026-12-20T23:31:23.000Z",
  });
  const doctorCommand = ["omp-verify", "--config", "/c", "doctor", "--run", "ov-2"];
  const doctorFailure = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:35:00.000Z",
    ok: false,
    failedPhase: "doctor",
    failedStep: null,
    failedCommand: { argv: doctorCommand, error: "get_state failed" },
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const gotchaMarked = checkMark({
    report: reportForMarks({ drives: [doctorFailure] }),
    feature,
    configSha256: CONFIG_SHA,
    request: { kind: "unreachable", prerequisite: "helper binary" },
    now: "2026-12-20T23:50:00.000Z",
  });
  assert.deepEqual(gotchaMarked, {
    feature: "shout",
    at: "2026-12-20T23:50:00.000Z",
    kind: "unreachable",
    prerequisite: "helper binary",
    route: {
      phase: "doctor",
      step: null,
      command: doctorCommand,
      error: "get_state failed",
    },
    driveAt: "2026-12-20T23:35:00.000Z",
  });
});

function currentFeature(
  id: string,
  sha256: string,
  preconditions: string[] = ["none"],
  gotchas: string[] = ["none"],
): { id: string; file: FeatureFile; sha256: string } {
  return { id, file: markFeature(id, preconditions, gotchas), sha256 };
}

function outcomeInput(input: {
  report: MaintainReport;
  features: Array<{ id: string; file: FeatureFile; sha256: string }>;
  configSha256?: string;
  skillFiles?: Record<string, string>;
  productChanges?: string[];
  mapCheckOk?: boolean;
}) {
  return {
    report: input.report,
    currentFeatures: input.features,
    configSha256: input.configSha256 ?? CONFIG_SHA,
    skillFiles: input.skillFiles ?? {},
    productChanges: input.productChanges ?? [],
    mapCheckOk: input.mapCheckOk ?? true,
  };
}

const SHOUT_PATH = ".omp/skills/verify/features/shout.md";

ruleTest("Rule: decideOutcome returns clean for an unchanged pass with every feature driven ok", () => {
  const features = [currentFeature("shout", FEATURE_SHA)];
  const drive = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:31:23.000Z",
    ok: true,
    runIds: ["ov-20261220233123-abcdef"],
    evidenceDirs: ["/evidence/ov-1"],
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const report = reportForMarks({ drives: [drive] });
  report.base = {
    head: "a".repeat(40),
    skillFiles: { [SHOUT_PATH]: FEATURE_SHA, ".omp/skills/verify/config.json": CONFIG_SHA },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features,
      skillFiles: { [SHOUT_PATH]: FEATURE_SHA, ".omp/skills/verify/config.json": CONFIG_SHA },
    }),
  );
  assert.deepEqual(decision, {
    outcome: "clean",
    reasons: [],
    skillChanges: [],
    verifiedUnreachable: [],
    drift: [],
    regressions: [],
  });
});

ruleTest("Rule: decideOutcome returns changed with sorted skill changes and a deterministic PR body naming files, drift notes, and proving runs", () => {
  const features = [currentFeature("shout", FEATURE_SHA)];
  const drive = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:31:23.000Z",
    ok: true,
    runIds: ["ov-20261220233123-abcdef", "ov-20261220233124-123456"],
    evidenceDirs: ["/evidence/ov-1", "/evidence/ov-2"],
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const report = reportForMarks({
    drives: [drive],
    marks: [
      {
        feature: "shout",
        at: "2026-12-20T23:40:00.000Z",
        kind: "drift",
        note: "tool renamed to yell",
        driveAt: "2026-12-20T23:31:23.000Z",
      },
    ],
  });
  report.base = {
    head: "a".repeat(40),
    skillFiles: {
      [SHOUT_PATH]: "old-feature-sha",
      ".omp/skills/verify/config.json": "old-config-sha",
      ".omp/skills/verify/old.md": "deleted-sha",
    },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features,
      skillFiles: {
        [SHOUT_PATH]: FEATURE_SHA,
        ".omp/skills/verify/config.json": CONFIG_SHA,
        ".omp/skills/verify/added.md": "added-sha",
      },
    }),
  );
  assert.deepEqual(decision, {
    outcome: "changed",
    reasons: [],
    skillChanges: [
      ".omp/skills/verify/added.md",
      ".omp/skills/verify/config.json",
      SHOUT_PATH,
      ".omp/skills/verify/old.md",
    ],
    verifiedUnreachable: [],
    drift: [{ feature: "shout", note: "tool renamed to yell" }],
    regressions: [],
  });
  const body = renderPrBody(report, decision);
  assert.equal(body, renderPrBody(report, decision));
  for (const expected of [
    ".omp/skills/verify/added.md",
    ".omp/skills/verify/config.json",
    SHOUT_PATH,
    ".omp/skills/verify/old.md",
    "tool renamed to yell",
    "ov-20261220233123-abcdef",
    "ov-20261220233124-123456",
    "/evidence/ov-1",
    "/evidence/ov-2",
  ]) {
    assert.ok(body.includes(expected), `PR body must include ${expected}:\n${body}`);
  }
});

ruleTest("Rule: decideOutcome blocks regression and regression-map-edited with evidence dirs", () => {
  const features = [currentFeature("shout", FEATURE_SHA)];
  const failed = makeDriveRecord({
    feature: "shout",
    at: "2026-12-20T23:31:23.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 2, action: "Assert tool", command: ["omp-verify"], error: "tool missing" },
    failedCommand: { argv: ["omp-verify"], error: "tool missing" },
    evidenceDirs: ["/evidence/ov-1", "/evidence/ov-2"],
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const regression: Mark = {
    feature: "shout",
    at: "2026-12-20T23:40:00.000Z",
    kind: "regression",
    note: "execute throws",
    driveAt: "2026-12-20T23:31:23.000Z",
  };
  const report = reportForMarks({ drives: [failed], marks: [regression] });
  report.base = {
    head: "a".repeat(40),
    skillFiles: { [SHOUT_PATH]: FEATURE_SHA },
  };
  const first = decideOutcome(
    outcomeInput({
      report,
      features,
      skillFiles: { [SHOUT_PATH]: FEATURE_SHA },
    }),
  );
  assert.equal(first.outcome, "blocked");
  assert.deepEqual(
    first.reasons.map((reason) => ({ code: reason.code, feature: reason.feature })),
    [{ code: "regression", feature: "shout" }],
  );
  assert.ok(first.reasons[0]?.message.includes("shout"), first.reasons[0]?.message);
  assert.ok(first.reasons[0]?.message.includes("execute throws"), first.reasons[0]?.message);
  assert.ok(first.reasons[0]?.message.includes("/evidence/ov-1"), first.reasons[0]?.message);
  assert.deepEqual(first.regressions, [
    { feature: "shout", note: "execute throws", evidenceDirs: ["/evidence/ov-1", "/evidence/ov-2"] },
  ]);

  report.base = {
    head: "a".repeat(40),
    skillFiles: { [SHOUT_PATH]: "old-feature-sha" },
  };
  report.marks = [
    regression,
    {
      feature: "shout",
      at: "2026-12-20T23:41:00.000Z",
      kind: "drift",
      note: "edited",
      driveAt: "2026-12-20T23:31:23.000Z",
    },
  ];
  const second = decideOutcome(
    outcomeInput({
      report,
      features,
      skillFiles: { [SHOUT_PATH]: FEATURE_SHA },
    }),
  );
  assert.equal(second.outcome, "blocked");
  assert.deepEqual(
    second.reasons.map((reason) => reason.code),
    ["regression", "regression-map-edited"],
  );
  assert.ok(second.reasons[1]?.message.includes(SHOUT_PATH), second.reasons[1]?.message);
});

ruleTest("Rule: decideOutcome lists every blocked reason in order across features", () => {
  const features = [
    currentFeature("a", "sha-a"),
    currentFeature("b", "sha-b"),
    currentFeature("c", "sha-c"),
    currentFeature("d", "sha-d"),
  ];
  const drives = [
    makeDriveRecord({
      feature: "a",
      at: "2026-12-20T23:31:23.000Z",
      ok: false,
      failedPhase: "drive",
      failedStep: { n: 2, action: "Assert", command: ["omp-verify"], error: "boom" },
      failedCommand: { argv: ["omp-verify"], error: "boom" },
      evidenceDirs: ["/ev/a"],
      featureSha256: "sha-a",
      configSha256: CONFIG_SHA,
    }),
    makeDriveRecord({
      feature: "b",
      at: "2026-12-20T23:31:23.000Z",
      ok: true,
      evidenceDirs: ["/ev/b"],
      featureSha256: "old-sha-b",
      configSha256: CONFIG_SHA,
    }),
    makeDriveRecord({
      feature: "d",
      at: "2026-12-20T23:31:23.000Z",
      ok: false,
      failedPhase: "drive",
      failedStep: { n: 1, action: "Go", command: ["omp-verify"], error: "down" },
      failedCommand: { argv: ["omp-verify"], error: "down" },
      evidenceDirs: ["/ev/d"],
      featureSha256: "sha-d",
      configSha256: CONFIG_SHA,
    }),
  ];
  const report = reportForMarks({
    features: ["a", "b", "c", "d"],
    drives,
    marks: [
      {
        feature: "a",
        at: "2026-12-20T23:40:00.000Z",
        kind: "regression",
        note: "execute throws",
        driveAt: "2026-12-20T23:31:23.000Z",
      },
    ],
    doctorFailures: 2,
  });
  const aPath = ".omp/skills/verify/features/a.md";
  report.base = {
    head: "a".repeat(40),
    skillFiles: {
      [aPath]: "old-a",
      ".omp/skills/verify/features/b.md": "sha-b",
      ".omp/skills/verify/features/c.md": "sha-c",
      ".omp/skills/verify/features/d.md": "sha-d",
    },
  };
  const productChanges = Array.from({ length: 12 }, (_, index) => `src/product-${index}.ts`);
  const decision = decideOutcome(
    outcomeInput({
      report,
      features,
      skillFiles: {
        [aPath]: "sha-a",
        ".omp/skills/verify/features/b.md": "sha-b",
        ".omp/skills/verify/features/c.md": "sha-c",
        ".omp/skills/verify/features/d.md": "sha-d",
      },
      productChanges,
      mapCheckOk: false,
    }),
  );
  assert.equal(decision.outcome, "blocked");
  assert.deepEqual(
    decision.reasons.map((reason) => ({
      code: reason.code,
      feature: reason.feature ?? null,
    })),
    [
      { code: "doctor", feature: null },
      { code: "regression", feature: "a" },
      { code: "regression-map-edited", feature: "a" },
      { code: "product-code", feature: null },
      { code: "not-driven", feature: "c" },
      { code: "stale-drive", feature: "b" },
      { code: "unresolved", feature: "d" },
      { code: "drift-unnoted", feature: "a" },
      { code: "map-check", feature: null },
    ],
  );
  const byCode = new Map(decision.reasons.map((reason) => [reason.code, reason.message]));
  assert.equal(byCode.get("doctor"), "doctor failed twice in this pass");
  const productMessage = byCode.get("product-code") ?? "";
  assert.ok(productMessage.includes("src/product-0.ts"), productMessage);
  assert.ok(productMessage.includes("src/product-9.ts"), productMessage);
  assert.ok(productMessage.includes("(and 2 more)"), productMessage);
  assert.ok(!productMessage.includes("src/product-10.ts"), productMessage);
  assert.ok((byCode.get("not-driven") ?? "").includes("c"));
  assert.ok((byCode.get("stale-drive") ?? "").includes("b"));
  assert.ok((byCode.get("unresolved") ?? "").includes("d"));
  assert.ok((byCode.get("drift-unnoted") ?? "").includes(aPath));
  assert.ok((byCode.get("map-check") ?? "").length > 0);
});

ruleTest("Rule: decideOutcome lists verified-unreachable for every outcome without blocking, and a stale unreachable mark blocks as unresolved", () => {
  const route: UnreachableRoute = {
    phase: "drive",
    step: 1,
    command: ["omp-verify", "--config", "/c", "omp", "prompt"],
    error: "missing prerequisite",
  };
  const unreachableMark: Mark = {
    feature: "u",
    at: "2026-12-20T23:40:00.000Z",
    kind: "unreachable",
    prerequisite: "TOKEN",
    route,
    driveAt: "2026-12-20T23:31:23.000Z",
  };
  const failed = makeDriveRecord({
    feature: "u",
    at: "2026-12-20T23:31:23.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Go", command: route.command, error: route.error },
    failedCommand: { argv: route.command, error: route.error },
    evidenceDirs: ["/ev/u"],
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const uPath = ".omp/skills/verify/features/u.md";
  const report = reportForMarks({
    features: ["u"],
    drives: [failed],
    marks: [unreachableMark],
  });
  report.base = {
    head: "a".repeat(40),
    skillFiles: { [uPath]: FEATURE_SHA },
  };
  const skillFiles = { [uPath]: FEATURE_SHA };
  const cleanFeatures = [currentFeature("u", FEATURE_SHA)];
  const cleanDecision = decideOutcome(
    outcomeInput({ report, features: cleanFeatures, skillFiles }),
  );
  assert.equal(cleanDecision.outcome, "clean");
  assert.deepEqual(cleanDecision.reasons, []);
  assert.deepEqual(cleanDecision.verifiedUnreachable, [
    { feature: "u", prerequisite: "TOKEN", route, evidenceDirs: ["/ev/u"] },
  ]);
  assert.deepEqual(cleanDecision.regressions, []);

  const blockedReport = { ...report, doctorFailures: 2 };
  const blockedDecision = decideOutcome(
    outcomeInput({ report: blockedReport, features: cleanFeatures, skillFiles }),
  );
  assert.equal(blockedDecision.outcome, "blocked");
  assert.deepEqual(blockedDecision.reasons.map((reason) => reason.code), ["doctor"]);
  assert.equal(blockedDecision.verifiedUnreachable.length, 1);

  const vPath = ".omp/skills/verify/features/v.md";
  const changedReport = {
    ...report,
    features: ["u", "v"],
    drives: [
      failed,
      makeDriveRecord({
        feature: "v",
        at: "2026-12-20T23:32:00.000Z",
        ok: true,
        runIds: ["ov-v"],
        evidenceDirs: ["/ev/v"],
        featureSha256: "sha-v",
        configSha256: CONFIG_SHA,
      }),
    ],
    marks: [
      unreachableMark,
      {
        feature: "v",
        at: "2026-12-20T23:42:00.000Z",
        kind: "drift" as const,
        note: "fixed v",
        driveAt: "2026-12-20T23:32:00.000Z",
      },
    ],
  };
  changedReport.base = {
    head: "a".repeat(40),
    skillFiles: { [uPath]: FEATURE_SHA, [vPath]: "old-v" },
  };
  const changedDecision = decideOutcome(
    outcomeInput({
      report: changedReport,
      features: [...cleanFeatures, currentFeature("v", "sha-v")],
      skillFiles: { [uPath]: FEATURE_SHA, [vPath]: "sha-v" },
    }),
  );
  assert.equal(changedDecision.outcome, "changed");
  assert.deepEqual(changedDecision.reasons, []);
  assert.equal(changedDecision.verifiedUnreachable.length, 1);
  const body = renderPrBody(changedReport, changedDecision);
  for (const expected of ["TOKEN", "drive", "missing prerequisite", "fixed v", "ov-v"]) {
    assert.ok(body.includes(expected), `PR body must include ${expected}:\n${body}`);
  }

  const laterFailed = makeDriveRecord({
    feature: "u",
    at: "2026-12-20T23:50:00.000Z",
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Go", command: route.command, error: "again" },
    failedCommand: { argv: route.command, error: "again" },
    evidenceDirs: ["/ev/u2"],
    featureSha256: FEATURE_SHA,
    configSha256: CONFIG_SHA,
  });
  const staleReport = reportForMarks({
    features: ["u"],
    drives: [failed, laterFailed],
    marks: [unreachableMark],
  });
  staleReport.base = {
    head: "a".repeat(40),
    skillFiles: { [uPath]: FEATURE_SHA },
  };
  const staleDecision = decideOutcome(
    outcomeInput({ report: staleReport, features: cleanFeatures, skillFiles }),
  );
  assert.equal(staleDecision.outcome, "blocked");
  assert.deepEqual(
    staleDecision.reasons.map((reason) => ({ code: reason.code, feature: reason.feature })),
    [{ code: "unresolved", feature: "u" }],
  );
  assert.deepEqual(staleDecision.verifiedUnreachable, []);
});

ruleTest("Rule: decideOutcome blocks current and removed regression features in current-map then ordered order", () => {
  const kept = currentFeature("kept", "sha-kept");
  const currentRegression = currentFeature("current-a", "sha-current-a");
  const atCurrent = "2026-12-20T23:31:23.000Z";
  const atRemovedZ = "2026-12-20T23:31:24.000Z";
  const atRemovedB = "2026-12-20T23:31:25.000Z";
  const failed = (
    feature: string,
    at: string,
    featureSha: string,
    evidence: string,
  ): DriveRecord =>
    makeDriveRecord({
      feature,
      at,
      ok: false,
      failedPhase: "drive",
      failedStep: { n: 1, action: "Go", command: ["omp-verify"], error: "boom" },
      failedCommand: { argv: ["omp-verify"], error: "boom" },
      evidenceDirs: [evidence],
      featureSha256: featureSha,
      configSha256: CONFIG_SHA,
    });
  const report = reportForMarks({
    features: ["removed-z", "kept", "current-a", "removed-b"],
    drives: [
      failed("removed-z", atRemovedZ, "sha-z", "/ev/removed-z"),
      makeDriveRecord({
        feature: "kept",
        at: "2026-12-20T23:31:23.000Z",
        ok: true,
        featureSha256: "sha-kept",
        configSha256: CONFIG_SHA,
      }),
      failed("current-a", atCurrent, "sha-current-a", "/ev/current-a"),
      failed("removed-b", atRemovedB, "sha-b", "/ev/removed-b"),
    ],
    marks: [
      {
        feature: "removed-z",
        at: "m1",
        kind: "regression",
        note: "z broken",
        driveAt: atRemovedZ,
      },
      {
        feature: "current-a",
        at: "m2",
        kind: "regression",
        note: "a broken",
        driveAt: atCurrent,
      },
      {
        feature: "removed-b",
        at: "m3",
        kind: "regression",
        note: "b broken",
        driveAt: atRemovedB,
      },
      { feature: "removed-z", at: "m4", kind: "drift", note: "z fixed", driveAt: null },
      { feature: "removed-b", at: "m5", kind: "drift", note: "b fixed", driveAt: null },
    ],
  });
  const keptPath = ".omp/skills/verify/features/kept.md";
  const currentPath = ".omp/skills/verify/features/current-a.md";
  const removedZPath = ".omp/skills/verify/features/removed-z.md";
  const removedBPath = ".omp/skills/verify/features/removed-b.md";
  report.base = {
    head: "a".repeat(40),
    skillFiles: {
      [keptPath]: "sha-kept",
      [currentPath]: "sha-current-a",
      [removedZPath]: "sha-z",
      [removedBPath]: "sha-b",
    },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features: [kept, currentRegression],
      skillFiles: { [keptPath]: "sha-kept", [currentPath]: "sha-current-a" },
    }),
  );
  assert.equal(decision.outcome, "blocked");
  assert.deepEqual(
    decision.reasons.map((reason) => ({ code: reason.code, feature: reason.feature })),
    [
      { code: "regression", feature: "current-a" },
      { code: "regression", feature: "removed-z" },
      { code: "regression", feature: "removed-b" },
      { code: "regression-map-edited", feature: "removed-z" },
      { code: "regression-map-edited", feature: "removed-b" },
      { code: "stale-drive", feature: "removed-z" },
      { code: "stale-drive", feature: "removed-b" },
    ],
  );
  assert.deepEqual(
    decision.regressions.map((entry) => entry.feature),
    ["current-a", "removed-z", "removed-b"],
  );
});

ruleTest("Rule: decideOutcome reports deleted driven files as stale-drive and changed feature files without drift as drift-unnoted", () => {
  const kept = currentFeature("kept", "sha-kept");
  const at = "2026-12-20T23:31:23.000Z";
  const report = reportForMarks({
    features: ["kept", "removed-stale", "removed-nodrift", "removed-undriven"],
    drives: [
      makeDriveRecord({
        feature: "kept",
        at,
        ok: true,
        featureSha256: "sha-kept",
        configSha256: CONFIG_SHA,
      }),
      makeDriveRecord({
        feature: "removed-stale",
        at: "2026-12-20T23:31:24.000Z",
        ok: true,
        featureSha256: "sha-stale",
        configSha256: CONFIG_SHA,
      }),
      makeDriveRecord({
        feature: "removed-nodrift",
        at: "2026-12-20T23:31:25.000Z",
        ok: true,
        featureSha256: "sha-nodrift",
        configSha256: CONFIG_SHA,
      }),
    ],
    marks: [
      { feature: "removed-stale", at: "m1", kind: "drift", note: "noted", driveAt: null },
    ],
  });
  report.base = {
    head: "a".repeat(40),
    skillFiles: {
      ".omp/skills/verify/features/kept.md": "sha-kept",
      ".omp/skills/verify/features/removed-stale.md": "sha-stale",
      ".omp/skills/verify/features/removed-nodrift.md": "sha-nodrift",
      ".omp/skills/verify/features/removed-undriven.md": "sha-undriven",
      ".omp/skills/verify/features/README.md": "old-readme",
      ".omp/skills/verify/features/sub/nested.md": "old-nested",
      ".omp/skills/verify/SKILL.md": "old-skill",
    },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features: [kept],
      skillFiles: {
        ".omp/skills/verify/features/kept.md": "sha-kept",
        ".omp/skills/verify/features/README.md": "new-readme",
        ".omp/skills/verify/features/sub/nested.md": "new-nested",
        ".omp/skills/verify/SKILL.md": "new-skill",
      },
    }),
  );
  assert.equal(decision.outcome, "blocked");
  assert.deepEqual(
    decision.reasons.map((reason) => ({ code: reason.code, feature: reason.feature })),
    [
      { code: "not-driven", feature: "removed-undriven" },
      { code: "stale-drive", feature: "removed-stale" },
      { code: "stale-drive", feature: "removed-nodrift" },
      { code: "drift-unnoted", feature: "removed-nodrift" },
      { code: "drift-unnoted", feature: "removed-undriven" },
    ],
  );
});

ruleTest("Rule: decideOutcome blocks a deleted undriven feature from marks or skill changes as not-driven", () => {
  const kept = currentFeature("kept", "sha-kept");
  const report = reportForMarks({
    features: ["kept", "gone"],
    drives: [
      makeDriveRecord({
        feature: "kept",
        at: "2026-12-20T23:31:23.000Z",
        ok: true,
        featureSha256: "sha-kept",
        configSha256: CONFIG_SHA,
      }),
    ],
    marks: [{ feature: "gone", at: "m1", kind: "drift", note: "deleted", driveAt: null }],
  });
  report.base = {
    head: "a".repeat(40),
    skillFiles: {
      ".omp/skills/verify/features/kept.md": "sha-kept",
      ".omp/skills/verify/features/gone.md": "sha-gone",
      ".omp/skills/verify/features/ghost.md": "sha-ghost",
    },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features: [kept],
      skillFiles: { ".omp/skills/verify/features/kept.md": "sha-kept" },
    }),
  );
  assert.equal(decision.outcome, "blocked");
  assert.deepEqual(
    decision.reasons.map((reason) => ({ code: reason.code, feature: reason.feature })),
    [
      { code: "not-driven", feature: "gone" },
      { code: "not-driven", feature: "ghost" },
      { code: "drift-unnoted", feature: "ghost" },
    ],
  );
  assert.equal(decision.reasons[0]?.message, "Feature gone was not driven in this pass");
});

ruleTest("Rule: renderPrBody lists only passing drives as proven changes and names failed unreachable attempts separately", () => {
  const passing = currentFeature("passing", "sha-passing");
  const unreachable = currentFeature("unreachable", "sha-unreachable");
  const route: UnreachableRoute = {
    phase: "drive",
    step: 1,
    command: ["omp-verify", "--config", "/c", "omp", "prompt"],
    error: "TOKEN missing",
  };
  const atPassing = "2026-12-20T23:31:23.000Z";
  const atFailed = "2026-12-20T23:31:24.000Z";
  const passingDrive = makeDriveRecord({
    feature: "passing",
    at: atPassing,
    ok: true,
    runIds: ["ov-pass"],
    evidenceDirs: ["/ev/pass"],
    featureSha256: "sha-passing",
    configSha256: CONFIG_SHA,
  });
  const failedDrive = makeDriveRecord({
    feature: "unreachable",
    at: atFailed,
    ok: false,
    failedPhase: "drive",
    failedStep: { n: 1, action: "Go", command: route.command, error: route.error },
    failedCommand: { argv: route.command, error: route.error },
    runIds: ["ov-fail"],
    evidenceDirs: ["/ev/fail"],
    featureSha256: "sha-unreachable",
    configSha256: CONFIG_SHA,
  });
  const report = reportForMarks({
    features: ["passing", "unreachable"],
    drives: [passingDrive, failedDrive],
    marks: [
      { feature: "passing", at: "m1", kind: "drift", note: "fixed pass", driveAt: atPassing },
      {
        feature: "unreachable",
        at: "m2",
        kind: "drift",
        note: "added token gotcha",
        driveAt: atFailed,
      },
      {
        feature: "unreachable",
        at: "m3",
        kind: "unreachable",
        prerequisite: "TOKEN",
        route,
        driveAt: atFailed,
      },
    ],
  });
  const passingPath = ".omp/skills/verify/features/passing.md";
  const unreachablePath = ".omp/skills/verify/features/unreachable.md";
  report.base = {
    head: "a".repeat(40),
    skillFiles: { [passingPath]: "old-passing", [unreachablePath]: "old-unreachable" },
  };
  const decision = decideOutcome(
    outcomeInput({
      report,
      features: [passing, unreachable],
      skillFiles: {
        [passingPath]: "sha-passing",
        [unreachablePath]: "sha-unreachable",
      },
    }),
  );
  assert.equal(decision.outcome, "changed");
  assert.deepEqual(decision.reasons, []);
  const body = renderPrBody(report, decision);
  const proven = prSection(body, "Proven changes");
  assert.ok(
    proven.includes(`- ${passingPath}: passing runs ov-pass; evidence /ev/pass`),
    body,
  );
  assert.equal(proven.includes("ov-fail"), false, proven);
  assert.equal(proven.includes(unreachablePath), false, proven);
  const attempted = prSection(body, "Attempted, verified unreachable");
  assert.ok(
    attempted.includes(
      `- ${unreachablePath}: verified-unreachable; attempted runs ov-fail; evidence /ev/fail`,
    ),
    body,
  );
  const verified = prSection(body, "Verified unreachable");
  assert.ok(verified.includes("TOKEN"), body);
  assert.ok(verified.includes("TOKEN missing"), body);
});

ruleTest("Rule: newPassId and isValidPassId mirror run id rules with the mv- prefix", () => {
  assert.equal(
    newPassId(new Date("2026-12-20T23:31:23Z"), () => "ABCDEF"),
    "mv-20261220233123-abcdef",
  );
  assert.equal(
    newPassId(new Date("2026-01-02T03:04:05Z"), () => "ab"),
    "mv-20260102030405-ab0000",
  );
  assert.equal(isValidPassId("mv-20261220233123-abcdef"), true);
  for (const invalid of ["", "ov-20261220233123-abcdef", "pass", "mv-a/b", "mv-a\\b", "mv-."]) {
    assert.equal(isValidPassId(invalid), false, invalid);
  }
  assert.equal(isValidPassId("mv-.."), false);
  assert.equal(isValidPassId("mv-"), false);
});
