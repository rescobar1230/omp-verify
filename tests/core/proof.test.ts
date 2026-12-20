import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { RepoConfig } from "../../src/core/config.ts";
import type { SurfaceKind } from "../../src/core/detect.ts";
import { VerifyError } from "../../src/core/errors.ts";
import { parseFeatureFile, type FeatureFile } from "../../src/core/feature-map.ts";
import {
  planProof,
  proofOutcome,
  substitute,
  type PhaseResult,
  type ProofPhase,
} from "../../src/core/proof.ts";

const ENV_KEYS = ["OMP_VERIFY_HOME", "OMP_VERIFY_PROFILES_DIR"] as const;
const previousEnv: Record<string, string | undefined> = {};
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--config",
  "--feature",
  "--omp-bin",
  "--step-timeout",
  "--run",
  "--expect-exit",
  "--timeout",
  "--seed",
  "--env",
  "--pass-env",
]);

before(() => {
  for (const key of ENV_KEYS) {
    previousEnv[key] = process.env[key];
    process.env[key] = mkdtempSync(join(tmpdir(), `omp-verify-${key.toLowerCase()}-`));
  }
});

after(() => {
  for (const key of ENV_KEYS) {
    const previous = previousEnv[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
});

function featureFor(commands: string[]): FeatureFile {
  const lines = [
    "# demo",
    "",
    "Summary line",
    "",
    "## Sub-features",
    "",
    "- demo",
    "",
    "## How to get to it (user POV)",
    "",
    "Use demo.",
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
  const parsed = parseFeatureFile("demo.md", lines.join("\n"));
  assert.deepEqual(parsed.problems, []);
  return parsed;
}

function configFor(
  surface: SurfaceKind,
  run?: RepoConfig["run"],
): RepoConfig {
  return {
    driver: { name: "omp-verify", version: "0.1.0" },
    surface,
    launch: { extensions: [], skills: [], maxCostUsd: 0.5, maxTimeSec: 600 },
    ...(run === undefined ? {} : { run }),
    proven: null,
  };
}

function phaseResult(phase: ProofPhase, ok: boolean): PhaseResult {
  return {
    phase,
    argv: ["omp-verify", phase],
    exitCode: ok ? 0 : 1,
    ok,
    durationMs: 1,
    timedOut: false,
    envelope: ok ? { ok: true, command: phase, data: {} } : null,
  };
}

test("Rule: planProof lists every omp phase and forwards --omp-bin to launch and doctor", () => {
  const feature = featureFor([
    "omp-verify omp prompt --run <run-id> -- hello",
    "omp-verify omp tools --run <run-id> --expect-called shout",
  ]);
  for (const surface of ["omp-extension", "omp-skill"] as const) {
    const planned = planProof({
      config: configFor(surface),
      feature,
      ompBin: "/fake/omp",
      valueOptions: VALUE_OPTIONS,
    });
    assert.deepEqual(
      planned.map((entry) => entry.phase),
      ["launch", "doctor", "drive", "drive", "stop", "cleanup", "evidence"],
    );
    assert.ok(planned.every((entry) => entry.argv[0] === "omp-verify"));
    assert.deepEqual(planned[0]?.argv, [
      "omp-verify",
      "omp",
      "launch",
      "--omp-bin",
      "/fake/omp",
    ]);
    assert.equal(planned[0]?.runScoped, false);
    assert.deepEqual(planned[1]?.argv, [
      "omp-verify",
      "doctor",
      "--run",
      "<run-id>",
      "--omp-bin",
      "/fake/omp",
    ]);
    assert.equal(planned[1]?.runScoped, true);
    assert.deepEqual(planned[2]?.argv, feature.steps[0]?.argv);
    assert.equal(planned[2]?.label, "Step 1: Run 1");
    assert.equal(planned[2]?.runScoped, true);
    assert.deepEqual(planned[3]?.argv, feature.steps[1]?.argv);
    assert.equal(planned[3]?.label, "Step 2: Run 2");
    assert.deepEqual(planned[4]?.argv, [
      "omp-verify",
      "omp",
      "stop",
      "--run",
      "<run-id>",
    ]);
    assert.equal(planned[4]?.runScoped, true);
    assert.deepEqual(planned[5]?.argv, [
      "omp-verify",
      "cleanup",
      "--run",
      "<run-id>",
    ]);
    assert.equal(planned[5]?.runScoped, true);
    assert.deepEqual(planned[6]?.argv, [
      "omp-verify",
      "evidence",
      "--run",
      "<run-id>",
    ]);
    assert.equal(planned[6]?.runScoped, true);

    const withoutBin = planProof({
      config: configFor(surface),
      feature,
      ompBin: null,
      valueOptions: VALUE_OPTIONS,
    });
    assert.deepEqual(withoutBin[0]?.argv, ["omp-verify", "omp", "launch"]);
    assert.deepEqual(withoutBin[1]?.argv, ["omp-verify", "doctor", "--run", "<run-id>"]);
  }
});

test("Rule: planProof lists no launch or stop for CLI surfaces and forwards no --omp-bin", () => {
  const feature = featureFor([
    "omp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help",
    "omp-verify evidence --run <run-id>",
  ]);
  const nodePlanned = planProof({
    config: configFor("node-cli", { command: ["node", "bin/x.js"] }),
    feature,
    ompBin: "/fake/omp",
    valueOptions: VALUE_OPTIONS,
  });
  assert.deepEqual(
    nodePlanned.map((entry) => entry.phase),
    ["doctor", "drive", "drive", "cleanup", "evidence"],
  );
  assert.ok(nodePlanned.every((entry) => !entry.argv.includes("--omp-bin")));
  assert.ok(nodePlanned.every((entry) => entry.argv[0] === "omp-verify"));
  assert.deepEqual(nodePlanned[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "node",
    "<repo>/bin/x.js",
    "--help",
  ]);
  assert.equal(nodePlanned[0]?.runScoped, false);
  assert.deepEqual(nodePlanned[1]?.argv, feature.steps[0]?.argv);
  assert.equal(nodePlanned[1]?.runScoped, false);
  assert.deepEqual(nodePlanned[2]?.argv, feature.steps[1]?.argv);
  assert.equal(nodePlanned[2]?.runScoped, true);
  assert.deepEqual(nodePlanned[3]?.argv, [
    "omp-verify",
    "cleanup",
    "--run",
    "<run-id>",
  ]);
  assert.deepEqual(nodePlanned[4]?.argv, [
    "omp-verify",
    "evidence",
    "--run",
    "<run-id>",
  ]);

  const pythonPlanned = planProof({
    config: configFor("python-cli", { command: ["python", "-m", "pkg.mod"] }),
    feature,
    ompBin: null,
    valueOptions: VALUE_OPTIONS,
  });
  assert.deepEqual(
    pythonPlanned.map((entry) => entry.phase),
    ["doctor", "drive", "drive", "cleanup", "evidence"],
  );
  assert.deepEqual(pythonPlanned[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "python",
    "-m",
    "pkg.mod",
    "--help",
  ]);
});

test("Rule: planProof refuses lifecycle drive steps naming file and line", () => {
  const commands = [
    "omp-verify omp launch",
    "omp-verify omp stop --run <run-id>",
    "omp-verify cleanup --run <run-id>",
    "omp-verify proof run",
  ];
  for (const command of commands) {
    const feature = featureFor([command]);
    const line = feature.steps[0]?.line;
    assert.equal(typeof line, "number");
    assert.throws(
      () =>
        planProof({
          config: configFor("omp-extension"),
          feature,
          ompBin: null,
          valueOptions: VALUE_OPTIONS,
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes(`demo.md:${line}`), error.message);
        assert.equal(
          error.fix,
          "remove the lifecycle step; proof run launches, stops and cleans up itself",
        );
        return true;
      },
    );
  }
});

test("Rule: planProof refuses lifecycle steps behind global options", () => {
  const commands = [
    "omp-verify --config p proof run",
    "omp-verify --config=p cleanup --run <run-id>",
    "omp-verify omp --config p launch",
    "omp-verify omp --config=p stop --run <run-id>",
    "omp-verify --help omp launch",
  ];
  for (const command of commands) {
    const feature = featureFor([command]);
    const line = feature.steps[0]?.line;
    assert.equal(typeof line, "number");
    assert.throws(
      () =>
        planProof({
          config: configFor("omp-extension"),
          feature,
          ompBin: null,
          valueOptions: VALUE_OPTIONS,
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes(`demo.md:${line}`), error.message);
        assert.equal(
          error.fix,
          "remove the lifecycle step; proof run launches, stops and cleans up itself",
        );
        return true;
      },
    );
  }

  const allowed = featureFor([
    "omp-verify --config p omp prompt --run <run-id> -- proof run cleanup",
    "omp-verify omp --help tools --run <run-id>",
  ]);
  assert.doesNotThrow(() =>
    planProof({
      config: configFor("omp-extension"),
      feature: allowed,
      ompBin: null,
      valueOptions: VALUE_OPTIONS,
    }),
  );
});

test("Rule: planProof refuses lifecycle steps behind command options and after --", () => {
  const commands = [
    "omp-verify --dry-run cleanup --run <run-id>",
    "omp-verify --feature x proof run",
    "omp-verify --step-timeout 2 proof run",
    "omp-verify omp --omp-bin /fake/omp launch",
    "omp-verify --config=x omp stop --run <run-id>",
    "omp-verify -- proof run",
  ];
  for (const command of commands) {
    const feature = featureFor([command]);
    const line = feature.steps[0]?.line;
    assert.equal(typeof line, "number");
    assert.throws(
      () =>
        planProof({
          config: configFor("omp-extension"),
          feature,
          ompBin: null,
          valueOptions: VALUE_OPTIONS,
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes(`demo.md:${line}`), error.message);
        assert.equal(
          error.fix,
          "remove the lifecycle step; proof run launches, stops and cleans up itself",
        );
        return true;
      },
    );
  }

  const allowed = featureFor([
    'omp-verify --config x omp prompt --run <run-id> -- "hello"',
  ]);
  assert.doesNotThrow(() =>
    planProof({
      config: configFor("omp-extension"),
      feature: allowed,
      ompBin: null,
      valueOptions: VALUE_OPTIONS,
    }),
  );
});

test("Rule: substitute replaces <run-id> and <repo> and fails without a run id", () => {
  assert.deepEqual(
    substitute(
      [
        "omp-verify",
        "cli",
        "run",
        "--",
        "node",
        "<repo>/bin/x.js",
        "--run",
        "<run-id>",
      ],
      { runId: "ov-123", repo: "/repo" },
    ),
    [
      "omp-verify",
      "cli",
      "run",
      "--",
      "node",
      "/repo/bin/x.js",
      "--run",
      "ov-123",
    ],
  );
  assert.deepEqual(
    substitute(["--run=<run-id>", "<repo>/x"], {
      runId: "ov-123",
      repo: "/repo",
    }),
    ["--run=ov-123", "/repo/x"],
  );
  assert.deepEqual(
    substitute(["omp-verify", "proof", "run", "--dry-run"], {
      runId: null,
      repo: "/repo",
    }),
    ["omp-verify", "proof", "run", "--dry-run"],
  );
  assert.deepEqual(substitute(["<repo>/x"], { runId: null, repo: "/repo" }), ["/repo/x"]);
  assert.throws(
    () =>
      substitute(["omp-verify", "omp", "tools", "--run", "<run-id>"], {
        runId: null,
        repo: "/repo",
      }),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "precondition");
      assert.ok(error.message.includes("<run-id>"), error.message);
      return true;
    },
  );
});

test("Rule: proofOutcome picks the first failed phase and builds proven from all passed phases", () => {
  const launch = phaseResult("launch", true);
  const doctor = phaseResult("doctor", false);
  const drive = phaseResult("drive", false);
  const failed = proofOutcome({
    results: [launch, doctor, drive],
    runIds: ["ov-a"],
    feature: "demo",
    driverVersion: "0.1.0",
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.failed, doctor);
  }

  const now = "2026-12-20T12:00:00.000Z";
  const passed = proofOutcome({
    results: [launch, phaseResult("doctor", true), phaseResult("drive", true)],
    runIds: ["ov-a", "ov-b"],
    feature: "demo",
    driverVersion: "0.1.0",
    now,
  });
  assert.equal(passed.ok, true);
  if (passed.ok) {
    assert.deepEqual(passed.proven, {
      runId: "ov-a",
      runIds: ["ov-a", "ov-b"],
      feature: "demo",
      at: now,
      driverVersion: "0.1.0",
    });
  }
});
