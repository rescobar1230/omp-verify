import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { RepoConfig } from "../../src/core/config.ts";
import type { SurfaceKind } from "../../src/core/detect.ts";
import { VerifyError } from "../../src/core/errors.ts";
import { parseFeatureFile, type FeatureFile } from "../../src/core/feature-map.ts";
import {
  isValidPassId,
  newPassId,
  phasesAfterFailedDrive,
  planMaintain,
  type MaintainReport,
} from "../../src/core/maintain.ts";
import type { PlannedPhase } from "../../src/core/proof.ts";
import {
  createReport,
  maintainReportPath,
} from "../../src/drivers/repo/maintain-store.ts";
import { withTempDir } from "../helpers.ts";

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

test("Rule: createReport refuses a pre-existing pass directory and leaves its contents byte-identical", () => {
  withTempDir((dir) => {
    const env = {
      ...process.env,
      OMP_VERIFY_HOME: join(dir, "home"),
      OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
    };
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
});

test("Rule: newPassId and isValidPassId mirror run id rules with the mv- prefix", () => {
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
