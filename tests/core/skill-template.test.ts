import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoConfig } from "../../src/core/config.ts";
import type {
  Detection,
  FeatureCandidate,
  RunCommand,
  SurfaceKind,
} from "../../src/core/detect.ts";
import { parseFeatureFile } from "../../src/core/feature-map.ts";
import {
  planInit,
  renderIndex,
  renderSkillMd,
  seedFeature,
  skillCommands,
} from "../../src/core/skill-template.ts";

function config(overrides: Partial<RepoConfig>): RepoConfig {
  return {
    driver: { name: "omp-verify", version: "0.1.0" },
    surface: "omp-extension",
    launch: {
      extensions: [],
      skills: [],
      maxCostUsd: 0.5,
      maxTimeSec: 600,
    },
    proven: null,
    ...overrides,
  };
}

test("Rule: skillCommands for omp surfaces uses omp launch, doctor, stop and cleanup with run id", () => {
  for (const surface of ["omp-extension", "omp-skill"] as const) {
    assert.deepEqual(skillCommands(config({ surface })), {
      launch: [["omp-verify", "omp", "launch"]],
      doctor: [["omp-verify", "doctor", "--run", "<run-id>"]],
      evidence: [["omp-verify", "evidence", "--run", "<run-id>"]],
      stop: [["omp-verify", "omp", "stop", "--run", "<run-id>"]],
      cleanup: [["omp-verify", "cleanup", "--run", "<run-id>"]],
    });
  }
});

test("Rule: skillCommands for CLI surfaces has no launch or stop and doctors through cli run", () => {
  assert.deepEqual(
    skillCommands(
      config({
        surface: "node-cli",
        run: { command: ["node", "bin/x.js"] },
      }),
    ),
    {
      launch: [],
      doctor: [
        [
          "omp-verify",
          "cli",
          "run",
          "--expect-exit",
          "0",
          "--",
          "node",
          "<repo>/bin/x.js",
          "--help",
        ],
      ],
      evidence: [["omp-verify", "evidence", "--run", "<run-id>"]],
      stop: [],
      cleanup: [["omp-verify", "cleanup", "--run", "<run-id>"]],
    },
  );

  assert.deepEqual(
    skillCommands(
      config({
        surface: "python-cli",
        run: { command: ["uv", "run", "foo"] },
      }),
    ).doctor,
    [
      [
        "omp-verify",
        "cli",
        "run",
        "--expect-exit",
        "0",
        "--",
        "uv",
        "run",
        "--project",
        "<repo>",
        "foo",
        "--help",
      ],
    ],
  );

  assert.deepEqual(
    skillCommands(
      config({
        surface: "python-cli",
        run: { command: ["python", "-m", "pkg.mod"] },
      }),
    ).doctor,
    [
      [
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
      ],
    ],
  );

  assert.deepEqual(
    skillCommands(
      config({
        surface: "node-cli",
        run: { command: ["node", "./cli.mjs"] },
      }),
    ).doctor[0]?.slice(6),
    ["node", "<repo>/cli.mjs", "--help"],
  );
});

test("Rule: root-level repo file paths are repo-absolute for node and non-js bins", () => {
  assert.deepEqual(
    skillCommands(
      config({
        surface: "node-cli",
        run: { command: ["node", "x.js"] },
      }),
    ).doctor[0]?.slice(6),
    ["node", "<repo>/x.js", "--help"],
  );
  assert.deepEqual(
    skillCommands(
      config({
        surface: "node-cli",
        run: { command: ["x"] },
      }),
    ).doctor[0]?.slice(6),
    ["<repo>/x", "--help"],
  );
  assert.deepEqual(
    skillCommands(
      config({
        surface: "node-cli",
        run: { command: ["bin/x"] },
      }),
    ).doctor[0]?.slice(6),
    ["<repo>/bin/x", "--help"],
  );

  const rootNode = seedParsed(
    candidate({
      id: "x",
      title: "x",
      kind: "bin",
      source: { path: "package.json", line: 4 },
    }),
    "node-cli",
    { command: ["node", "x.js"], source: "package.json#bin.x" },
  );
  assert.deepEqual(rootNode.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "node",
    "<repo>/x.js",
    "--help",
  ]);

  const rootNonJs = seedParsed(
    candidate({
      id: "x",
      title: "x",
      kind: "bin",
      source: { path: "package.json", line: 4 },
    }),
    "node-cli",
    { command: ["x"], source: "package.json#bin.x" },
  );
  assert.deepEqual(rootNonJs.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "<repo>/x",
    "--help",
  ]);
});

function candidate(overrides: Partial<FeatureCandidate>): FeatureCandidate {
  return {
    id: "shout",
    title: "shout",
    kind: "tool",
    source: { path: "src/extension.ts", line: 4 },
    ...overrides,
  };
}

function seedParsed(
  cand: FeatureCandidate,
  surface: SurfaceKind,
  run: RunCommand | null,
) {
  const seeded = seedFeature(cand, { surface, run });
  return { file: seeded.file, parsed: parseFeatureFile(seeded.file, seeded.text) };
}

test("Rule: seedFeature tool candidate prompts once and asserts tool call without error", () => {
  const { file, parsed } = seedParsed(candidate({}), "omp-extension", {
    command: ["omp-verify", "omp", "launch"],
    source: "driver",
  });
  assert.equal(file, "shout.md");
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.steps[0]?.argv, [
    "omp-verify",
    "omp",
    "prompt",
    "--run",
    "<run-id>",
    "--",
    "Use the shout tool once with a minimal valid input, then reply done.",
  ]);
  assert.equal(parsed.steps[0]?.result, "exit 0; `data.status` is `completed`");
  assert.deepEqual(parsed.steps[1]?.argv, [
    "omp-verify",
    "omp",
    "tools",
    "--run",
    "<run-id>",
    "--expect-called",
    "shout",
    "--expect-no-error",
  ]);
  assert.equal(parsed.steps[1]?.result, "exit 0; assertion `tools: called shout` passed");
});

test("Rule: seedFeature command candidate sends slash prompt and asserts settled state", () => {
  const { file, parsed } = seedParsed(
    candidate({
      id: "ping",
      title: "ping",
      kind: "command",
      source: { path: "ext/main.ts", line: 4 },
    }),
    "omp-extension",
    { command: ["omp-verify", "omp", "launch"], source: "driver" },
  );
  assert.equal(file, "ping.md");
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.steps[0]?.argv, [
    "omp-verify",
    "omp",
    "prompt",
    "--run",
    "<run-id>",
    "--",
    "/ping",
  ]);
  assert.equal(parsed.steps[0]?.result, "exit 0; `data.status` is `completed`");
  assert.deepEqual(parsed.steps[1]?.argv, [
    "omp-verify",
    "omp",
    "state",
    "--run",
    "<run-id>",
    "--expect",
    "isSettled=true",
  ]);
  assert.equal(
    parsed.steps[1]?.result,
    "exit 0; assertion `state: isSettled=true` passed",
  );
  const gotchas = parsed.sections.Gotchas?.body.join("\n") ?? "";
  assert.ok(
    gotchas.includes(
      "Seeded by omp-verify init from `ext/main.ts:4`; refine after the first live drive.",
    ),
  );
});

test("Rule: seedFeature skill candidate reads skill:// and asserts read path args", () => {
  const { file, parsed } = seedParsed(
    candidate({
      id: "hello-skill",
      title: "hello-skill",
      kind: "skill",
      source: { path: "SKILL.md", line: 2 },
    }),
    "omp-skill",
    { command: ["omp-verify", "omp", "launch"], source: "driver" },
  );
  assert.equal(file, "hello-skill.md");
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.steps[0]?.argv, [
    "omp-verify",
    "omp",
    "prompt",
    "--run",
    "<run-id>",
    "--",
    "Read skill://hello-skill and follow it for one minimal example, then reply done.",
  ]);
  assert.deepEqual(parsed.steps[1]?.argv, [
    "omp-verify",
    "omp",
    "tools",
    "--run",
    "<run-id>",
    "--expect-called",
    "read",
    "--expect-args",
    '{"path":"skill://hello-skill"}',
  ]);
  assert.equal(
    parsed.steps[1]?.result,
    'exit 0; assertion `tools: called read with {"path":"skill://hello-skill"}` passed',
  );
});

test("Rule: seedFeature bin matching the run source uses repo-absolute run argv with base gotcha only", () => {
  const { file, parsed } = seedParsed(
    candidate({
      id: "x",
      title: "x",
      kind: "bin",
      source: { path: "package.json", line: 4 },
    }),
    "node-cli",
    { command: ["node", "bin/x.js"], source: "package.json#bin.x" },
  );
  assert.equal(file, "x.md");
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.steps[0]?.argv, [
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
  assert.equal(
    parsed.steps[0]?.result,
    "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
  );
  assert.deepEqual(parsed.steps[1]?.argv, [
    "omp-verify",
    "evidence",
    "--run",
    "<run-id>",
  ]);
  assert.equal(parsed.steps[1]?.result, "exit 0; `data.summary.passed` is true");
  const gotchas = parsed.sections.Gotchas?.body.join("\n") ?? "";
  assert.ok(
    gotchas.includes(
      "Assumes `x --help` exits 0; if it does not, the journey fails here (never weaken it).",
    ),
    gotchas,
  );
  assert.equal(gotchas.includes("installed on PATH"), false);
});

test("Rule: seedFeature node-cli with two bins gives the second candidate the PATH fallback", () => {
  const { file, parsed } = seedParsed(
    candidate({
      id: "y",
      title: "y",
      kind: "bin",
      source: { path: "package.json", line: 5 },
    }),
    "node-cli",
    { command: ["node", "bin/x.js"], source: "package.json#bin.x" },
  );
  assert.equal(file, "y.md");
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "y",
    "--help",
  ]);
  const gotchas = parsed.sections.Gotchas?.body.join("\n") ?? "";
  assert.ok(
    gotchas.includes(
      "Assumes `y --help` exits 0; if it does not, the journey fails here (never weaken it).",
    ),
    gotchas,
  );
  assert.ok(
    gotchas.includes(
      "Assumes `y` is installed on PATH; if it is not, the journey fails here (never weaken it).",
    ),
    gotchas,
  );
});

test("Rule: seedFeature script uses uv --project when named and uv fallback for other scripts", () => {
  const matched = seedParsed(
    candidate({
      id: "foo",
      title: "foo",
      kind: "script",
      source: { path: "pyproject.toml", line: 6 },
    }),
    "python-cli",
    { command: ["uv", "run", "foo"], source: "pyproject.toml#project.scripts.foo" },
  );
  assert.deepEqual(matched.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "uv",
    "run",
    "--project",
    "<repo>",
    "foo",
    "--help",
  ]);
  assert.equal(
    (matched.parsed.sections.Gotchas?.body.join("\n") ?? "").includes("installed on PATH"),
    false,
  );

  const fallback = seedParsed(
    candidate({
      id: "bar",
      title: "bar",
      kind: "script",
      source: { path: "pyproject.toml", line: 7 },
    }),
    "python-cli",
    { command: ["uv", "run", "foo"], source: "pyproject.toml#project.scripts.foo" },
  );
  assert.deepEqual(fallback.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "uv",
    "run",
    "--project",
    "<repo>",
    "bar",
    "--help",
  ]);
  const fallbackGotchas = fallback.parsed.sections.Gotchas?.body.join("\n") ?? "";
  assert.ok(
    fallbackGotchas.includes(
      "Assumes `bar` is installed on PATH; if it is not, the journey fails here (never weaken it).",
    ),
  );

  const nonUvFallback = seedParsed(
    candidate({
      id: "bar",
      title: "bar",
      kind: "script",
      source: { path: "pyproject.toml", line: 7 },
    }),
    "python-cli",
    {
      command: ["python", "-m", "pkg.mod"],
      source: "pyproject.toml#project.scripts.foo",
    },
  );
  assert.deepEqual(nonUvFallback.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "bar",
    "--help",
  ]);
  const nonUvGotchas = nonUvFallback.parsed.sections.Gotchas?.body.join("\n") ?? "";
  assert.ok(
    nonUvGotchas.includes(
      "Assumes `bar` is installed on PATH; if it is not, the journey fails here (never weaken it).",
    ),
  );

  const noRun = seedParsed(
    candidate({
      id: "solo",
      title: "solo",
      kind: "bin",
      source: { path: "package.json", line: 4 },
    }),
    "node-cli",
    null,
  );
  assert.deepEqual(noRun.parsed.steps[0]?.argv, [
    "omp-verify",
    "cli",
    "run",
    "--expect-exit",
    "0",
    "--",
    "solo",
    "--help",
  ]);
});

function detectionWith(overrides: Partial<Detection>): Detection {
  return {
    surface: { kind: "omp-extension", markers: ["package.json"] },
    others: [],
    run: { command: ["omp-verify", "omp", "launch"], source: "driver" },
    extensions: ["./src/extension.ts"],
    skills: [],
    harnesses: [],
    featureCandidates: [candidate({})],
    existingSkill: null,
    ...overrides,
  };
}

test("Rule: planInit refusal and overwrite marking follow the existing skill listing", () => {
  const options = {
    model: null,
    thinking: null,
    maxCostUsd: null,
    maxTimeSec: null,
    force: false,
  };
  const existing = [
    ".omp/skills/verify/SKILL.md",
    ".omp/skills/verify/features/notes.txt",
  ];
  const refused = planInit({
    detection: detectionWith({ existingSkill: ".omp/skills/verify" }),
    surface: "omp-extension",
    options,
    driverVersion: "0.1.0",
    existing,
    repoName: "repo",
  });
  assert.equal(refused.refused, true);
  assert.deepEqual(
    refused.files.map(({ path, action }) => ({ path, action })),
    [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "overwrite" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
      { path: ".omp/skills/verify/features/shout.md", action: "create" },
    ],
  );

  const forced = planInit({
    detection: detectionWith({ existingSkill: ".omp/skills/verify" }),
    surface: "omp-extension",
    options: { ...options, force: true },
    driverVersion: "0.1.0",
    existing,
    repoName: "repo",
  });
  assert.equal(forced.refused, false);
  assert.deepEqual(
    forced.files.map(({ path, action }) => ({ path, action })),
    refused.files.map(({ path, action }) => ({ path, action })),
  );

  const fresh = planInit({
    detection: detectionWith({}),
    surface: "omp-extension",
    options: { ...options, force: true },
    driverVersion: "0.1.0",
    existing: [],
    repoName: "repo",
  });
  assert.equal(fresh.refused, false);
  assert.ok(fresh.files.every((file) => file.action === "create"));
});

test("Rule: planInit config keeps launch options by surface and only writes given overrides", () => {
  const plan = planInit({
    detection: detectionWith({
      featureCandidates: [],
    }),
    surface: "omp-skill",
    options: {
      model: "deepseek/deepseek-v4-flash",
      thinking: "high",
      maxCostUsd: 2,
      maxTimeSec: 30,
      force: false,
    },
    driverVersion: "9.9.9",
    existing: [],
    repoName: "repo",
  });
  assert.deepEqual(plan.config, {
    driver: { name: "omp-verify", version: "9.9.9" },
    surface: "omp-skill",
    launch: {
      extensions: [],
      skills: [],
      maxCostUsd: 2,
      maxTimeSec: 30,
      model: "deepseek/deepseek-v4-flash",
      thinking: "high",
    },
    proven: null,
  });
  assert.deepEqual(Object.keys(plan.config), [
    "driver",
    "surface",
    "launch",
    "proven",
  ]);
  assert.deepEqual(Object.keys(plan.config.launch ?? {}), [
    "extensions",
    "skills",
    "maxCostUsd",
    "maxTimeSec",
    "model",
    "thinking",
  ]);

  const withRun = planInit({
    detection: detectionWith({
      surface: { kind: "node-cli", markers: ["package.json"] },
      run: { command: ["node", "bin/x.js"], source: "package.json#bin.x" },
      extensions: [],
      featureCandidates: [],
    }),
    surface: "node-cli",
    options: {
      model: null,
      thinking: null,
      maxCostUsd: null,
      maxTimeSec: null,
      force: false,
    },
    driverVersion: "0.1.0",
    existing: [],
    repoName: "repo",
  });
  assert.deepEqual(withRun.config, {
    driver: { name: "omp-verify", version: "0.1.0" },
    surface: "node-cli",
    launch: {
      extensions: [],
      skills: [],
      maxCostUsd: 0.5,
      maxTimeSec: 600,
    },
    run: { command: ["node", "bin/x.js"] },
    proven: null,
  });
  assert.deepEqual(Object.keys(withRun.config), [
    "driver",
    "surface",
    "launch",
    "run",
    "proven",
  ]);
  assert.ok(
    withRun.files.some(
      (file) => file.path === ".omp/skills/verify/features/README.md",
    ),
  );
  assert.equal(
    withRun.files.some(
      (file) =>
        file.path.startsWith(".omp/skills/verify/features/") &&
        file.path.endsWith(".md") &&
        !file.path.endsWith("README.md"),
    ),
    false,
  );
});

test("Rule: renderIndex lists every feature once with the driving conventions", () => {
  const index = renderIndex([
    { id: "ping", title: "ping" },
    { id: "help", title: "help" },
  ]);
  assert.ok(index.startsWith("# "), index);
  assert.ok(index.includes("Driving conventions"), index);
  assert.ok(index.includes("SKILL.md Launch"), index);
  assert.ok(index.includes("`cli run` step creates its own run"), index);
  assert.ok(index.includes("`<run-id>` is always the most recent run created in this journey"), index);
  assert.ok(index.includes("`<repo>` is the absolute repo root"), index);
  assert.ok(index.includes("never a weaker journey"), index);
  assert.equal(index.split("- [ping](ping.md)").length - 1, 1);
  assert.equal(index.split("- [help](help.md)").length - 1, 1);
});

test("Rule: renderSkillMd embeds the given commands in ordered sections with the draft status", () => {
  const commands = skillCommands(
    config({ surface: "node-cli", run: { command: ["node", "bin/x.js"] } }),
  );
  const skillMd = renderSkillMd({ repoName: "repo", config: config({ surface: "node-cli" }), commands });
  const h2s = skillMd
    .split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.slice(3));
  assert.deepEqual(h2s, ["Launch", "Doctor", "Drive", "Evidence", "Cleanup"]);
  assert.ok(
    skillMd.includes(
      "```sh\nomp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help\n```",
    ),
    skillMd,
  );
  assert.ok(skillMd.includes("features/README.md"), skillMd);
  assert.ok(
    skillMd.includes(
      "A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.",
    ),
  );
});
