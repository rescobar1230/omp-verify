import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parseFeatureFile } from "../../src/core/feature-map.ts";
import { parseJsonObject, spawnCli, withTempDir } from "../helpers.ts";
import { makeFixtureRepo } from "../fixtures/repos.ts";

function mapCheckOk(value: unknown): boolean {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  const ok = "ok" in value ? value.ok : undefined;
  assert.equal(typeof ok, "boolean");
  return ok === true;
}

function envFor(dir: string): NodeJS.ProcessEnv {
  return {
    OMP_VERIFY_HOME: join(dir, "home"),
    OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
  };
}

function snapshotTree(root: string): Record<string, { mtimeMs: number; size: number }> {
  const entries: Record<string, { mtimeMs: number; size: number }> = {};
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const full = join(current, name);
      const stat = statSync(full);
      entries[rel] = { mtimeMs: stat.mtimeMs, size: stat.size };
      if (stat.isDirectory()) {
        walk(full, rel);
      }
    }
  };
  walk(root, "");
  return entries;
}

test("Story 16: init on omp-extension writes pinned config, SKILL.md and seeded feature map", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const env = envFor(dir);
    const result = await spawnCli(["init"], { cwd: repo, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "init");

    const skillDir = join(repo, ".omp", "skills", "verify");
    const configPath = join(skillDir, "config.json");
    assert.ok(existsSync(configPath), "config.json written");
    assert.ok(existsSync(join(skillDir, "SKILL.md")), "SKILL.md written");
    assert.ok(existsSync(join(skillDir, "features", "README.md")), "features/README.md written");
    assert.ok(existsSync(join(skillDir, "features", "shout.md")), "features/shout.md written");

    const expectedConfig = {
      driver: { name: "omp-verify", version: "0.1.0" },
      surface: "omp-extension",
      launch: {
        extensions: ["./src/extension.ts"],
        skills: [],
        maxCostUsd: 0.5,
        maxTimeSec: 600,
      },
      proven: null,
    };
    const configText = readFileSync(configPath, "utf8");
    assert.equal(configText, `${JSON.stringify(expectedConfig, null, 2)}\n`);
    const parsedConfig = JSON.parse(configText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsedConfig), ["driver", "surface", "launch", "proven"]);
    assert.deepEqual(Object.keys(parsedConfig.launch as object), [
      "extensions",
      "skills",
      "maxCostUsd",
      "maxTimeSec",
    ]);

    const data = body.data as Record<string, unknown>;
    assert.equal(data.repoRoot, resolve(repo));
    assert.equal(data.skillDir, ".omp/skills/verify");
    assert.equal(data.surface, "omp-extension");
    assert.deepEqual(data.config, expectedConfig);
    assert.deepEqual(data.features, ["shout"]);
    assert.deepEqual(data.files, [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "create" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
      { path: ".omp/skills/verify/features/shout.md", action: "create" },
    ]);
    assert.equal("dryRun" in data, false);
    assert.equal("refused" in data, false);
    const mapCheck = data.mapCheck as Record<string, unknown>;
    assert.equal(mapCheck.ok, true);
    assert.deepEqual(mapCheck, {
      index: { path: "README.md", ok: true, problems: [] },
      features: [
        { file: "shout.md", id: "shout", title: "shout", ok: true, problems: [] },
      ],
      ok: true,
    });

    const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    assert.ok(skillMd.startsWith("---\nname: verify\n"), skillMd);
    assert.ok(skillMd.includes("description: "), "frontmatter description present");
    assert.ok(skillMd.includes("Use to verify a change to repo live before review"), skillMd);
    assert.ok(skillMd.includes("omp-extension"), "description names surface");
    assert.ok(
      skillMd.includes(
        "Status: Draft until `proven` in config.json is set by `omp-verify proof run`.",
      ),
      skillMd,
    );
    const h2s = skillMd
      .split("\n")
      .filter((line) => line.startsWith("## "))
      .map((line) => line.slice(3));
    assert.deepEqual(h2s, ["Launch", "Doctor", "Drive", "Evidence", "Cleanup"]);
    assert.ok(skillMd.includes("```sh\nomp-verify omp launch\n```"), skillMd);
    assert.ok(skillMd.includes("```sh\nomp-verify doctor --run <run-id>\n```"), skillMd);
    assert.ok(skillMd.includes("```sh\nomp-verify evidence --run <run-id>\n```"), skillMd);
    assert.ok(skillMd.includes("```sh\nomp-verify omp stop --run <run-id>\n```"), skillMd);
    assert.ok(skillMd.includes("```sh\nomp-verify cleanup --run <run-id>\n```"), skillMd);
    assert.ok(skillMd.includes("features/README.md"), "Drive links index");
    assert.ok(
      skillMd.includes(
        "A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.",
      ),
      "Drive quotes never-weaken rule",
    );

    const index = readFileSync(join(skillDir, "features", "README.md"), "utf8");
    assert.ok(index.startsWith("# "), index);
    assert.ok(index.includes("Driving conventions"), index);
    assert.ok(
      index.includes("Feature-file grammar: `omp-verify map check --help`."),
      index,
    );
    assert.ok(index.includes("- [shout](shout.md)"), index);

    const featureText = readFileSync(join(skillDir, "features", "shout.md"), "utf8");
    const parsed = parseFeatureFile("shout.md", featureText);
    assert.deepEqual(parsed.problems, []);
    assert.equal(parsed.title, "shout");
    assert.ok(parsed.summary?.includes("src/extension.ts:4"), parsed.summary ?? "");
    assert.ok(parsed.preconditions.length >= 1, "preconditions present");
    assert.equal(parsed.steps.length, 2);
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
    const gotchas = parsed.sections.Gotchas?.body.join("\n") ?? "";
    assert.ok(
      gotchas.includes(
        "Seeded by omp-verify init from `src/extension.ts:4`; refine after the first live drive.",
      ),
      gotchas,
    );

    const evidence = await spawnCli(
      ["evidence", "--list", "--config", configPath],
      { cwd: repo, env },
    );
    assert.equal(evidence.code, 0, evidence.stdout + evidence.stderr);
    assert.equal(parseJsonObject(evidence.stdout).ok, true);

    const mapCheckCli = await spawnCli(["map", "check"], { cwd: repo, env });
    assert.equal(mapCheckCli.code, 0, mapCheckCli.stdout + mapCheckCli.stderr);
    assert.equal(parseJsonObject(mapCheckCli.stdout).ok, true);
  });
});

test("Story 16: init applies model, thinking, cost and time options and writes node-cli run command", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("node-cli", join(dir, "repo"));
    const env = envFor(dir);
    const result = await spawnCli(
      [
        "init",
        "--model",
        "deepseek/deepseek-v4-flash",
        "--thinking",
        "high",
        "--max-cost",
        "1.25",
        "--max-time",
        "45",
      ],
      { cwd: repo, env },
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
    const expectedConfig = {
      driver: { name: "omp-verify", version: "0.1.0" },
      surface: "node-cli",
      launch: {
        extensions: [],
        skills: [],
        maxCostUsd: 1.25,
        maxTimeSec: 45,
        model: "deepseek/deepseek-v4-flash",
        thinking: "high",
      },
      run: { command: ["node", "bin/x.js"] },
      proven: null,
    };
    assert.deepEqual(data.config, expectedConfig);
    const configText = readFileSync(
      join(repo, ".omp", "skills", "verify", "config.json"),
      "utf8",
    );
    assert.equal(configText, `${JSON.stringify(expectedConfig, null, 2)}\n`);
    const parsedConfig = JSON.parse(configText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsedConfig.launch as object), [
      "extensions",
      "skills",
      "maxCostUsd",
      "maxTimeSec",
      "model",
      "thinking",
    ]);

    const skillMd = readFileSync(join(repo, ".omp", "skills", "verify", "SKILL.md"), "utf8");
    assert.ok(
      skillMd.includes(
        "```sh\nomp-verify cli run --expect-exit 0 -- node <repo>/bin/x.js --help\n```",
      ),
      skillMd,
    );
    assert.equal(skillMd.includes("omp-verify omp launch"), false);
    assert.equal(skillMd.includes("omp-verify omp stop"), false);
    assert.ok(
      skillMd.includes("```sh\nomp-verify evidence --run <run-id>\n```"),
      skillMd,
    );
    assert.ok(
      skillMd.includes("```sh\nomp-verify cleanup --run <run-id>\n```"),
      skillMd,
    );
    assert.ok(skillMd.includes("features/README.md"), skillMd);
    assert.ok(
      skillMd.includes(
        "A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.",
      ),
      skillMd,
    );
  });
});

test("Story 16: mixed fixture --surface node-cli writes chosen run command and seeds only the bin feature", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("mixed", join(dir, "repo"));
    const env = envFor(dir);
    const result = await spawnCli(["init", "--surface", "node-cli"], { cwd: repo, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
    assert.equal(data.surface, "node-cli");
    assert.deepEqual(data.features, ["mixed"]);
    assert.deepEqual(data.config, {
      driver: { name: "omp-verify", version: "0.1.0" },
      surface: "node-cli",
      launch: {
        extensions: [],
        skills: [],
        maxCostUsd: 0.5,
        maxTimeSec: 600,
      },
      run: { command: ["node", "bin/cli.mjs"] },
      proven: null,
    });

    const featuresDir = join(repo, ".omp", "skills", "verify", "features");
    assert.deepEqual(readdirSync(featuresDir).sort(), ["README.md", "mixed.md"]);
    const index = readFileSync(join(featuresDir, "README.md"), "utf8");
    assert.ok(index.includes("- [mixed](mixed.md)"), index);
    assert.equal(index.includes("ping.md"), false, index);
    assert.equal(index.includes("help.md"), false, index);
    const mixed = parseFeatureFile(
      "mixed.md",
      readFileSync(join(featuresDir, "mixed.md"), "utf8"),
    );
    assert.deepEqual(mixed.problems, []);
    assert.deepEqual(mixed.steps[0]?.argv, [
      "omp-verify",
      "cli",
      "run",
      "--expect-exit",
      "0",
      "--",
      "node",
      "<repo>/bin/cli.mjs",
      "--help",
    ]);

    const mapCheckCli = await spawnCli(["map", "check"], { cwd: repo, env });
    assert.equal(mapCheckCli.code, 0, mapCheckCli.stdout + mapCheckCli.stderr);
    assert.equal(parseJsonObject(mapCheckCli.stdout).ok, true);
  });
});

const FIXTURE_KINDS_WITH_CANDIDATES = [
  "omp-extension",
  "node-cli",
  "python-cli-uv",
  "python-cli",
  "python-pytest",
  "omp-skill",
  "mixed",
  "node-harnesses",
  "existing-skill",
] as const;

test("Story 18: every fixture kind with candidates init round-trips through map check", async () => {
  await withTempDir(async (dir) => {
    for (const kind of FIXTURE_KINDS_WITH_CANDIDATES) {
      const repo = makeFixtureRepo(kind, join(dir, `repo-${kind}`));
      const env = envFor(dir);
      const initArgs = kind === "existing-skill" ? ["init", "--force"] : ["init"];
      const init = await spawnCli(initArgs, { cwd: repo, env });
      assert.equal(init.code, 0, `${kind}: ${init.stdout}${init.stderr}`);
      const initBody = parseJsonObject(init.stdout);
      assert.equal(initBody.ok, true, kind);
      const data = initBody.data as Record<string, unknown>;
      assert.equal(mapCheckOk(data.mapCheck), true, kind);
      assert.ok((data.features as unknown[]).length >= 1, kind);
      const config = data.config as {
        launch: { extensions: string[]; skills: string[] };
        run?: { command: string[] };
      };
      const expectedRun: Record<string, string[] | undefined> = {
        "omp-extension": undefined,
        "node-cli": ["node", "bin/x.js"],
        "python-cli-uv": ["uv", "run", "foo"],
        "python-cli": ["python", "-m", "pkg.mod"],
        "python-pytest": ["python", "-m", "app.cli"],
        "omp-skill": undefined,
        mixed: undefined,
        "node-harnesses": ["node", "bin/h.mjs"],
        "existing-skill": undefined,
      };
      assert.deepEqual(config.run?.command, expectedRun[kind], `${kind} run`);
      if (kind === "omp-skill") {
        assert.deepEqual(config.launch.skills, ["."], kind);
        assert.deepEqual(config.launch.extensions, [], kind);
      } else if (kind === "omp-extension" || kind === "existing-skill") {
        assert.deepEqual(config.launch.extensions, ["./src/extension.ts"], kind);
        assert.deepEqual(config.launch.skills, [], kind);
      } else if (kind === "mixed") {
        assert.deepEqual(config.launch.extensions, ["./ext/main.ts"], kind);
        assert.deepEqual(config.launch.skills, [], kind);
      } else {
        assert.deepEqual(config.launch.extensions, [], kind);
        assert.deepEqual(config.launch.skills, [], kind);
      }

      const mapCheck = await spawnCli(["map", "check"], { cwd: repo, env });
      assert.equal(mapCheck.code, 0, `${kind}: ${mapCheck.stdout}${mapCheck.stderr}`);
      const mapBody = parseJsonObject(mapCheck.stdout);
      assert.equal(mapBody.ok, true, kind);
      const mapData = mapBody.data as Record<string, unknown>;
      assert.equal(mapData.ok, true, kind);
    }
  });
});

test("Story 18: seeded feature steps match each candidate kind template", async () => {
  await withTempDir(async (dir) => {
    const env = envFor(dir);
    const checks: Array<{
      kind: (typeof FIXTURE_KINDS_WITH_CANDIDATES)[number];
      files: Record<
        string,
        {
          step1Argv: string[];
          step2Argv: string[];
          result1: string;
          result2: string;
          gotcha: string;
          noPathGotcha?: boolean;
        }
      >;
    }> = [
      {
        kind: "omp-extension",
        files: {
          "shout.md": {
            step1Argv: [
              "omp-verify",
              "omp",
              "prompt",
              "--run",
              "<run-id>",
              "--",
              "Use the shout tool once with a minimal valid input, then reply done.",
            ],
            step2Argv: [
              "omp-verify",
              "omp",
              "tools",
              "--run",
              "<run-id>",
              "--expect-called",
              "shout",
              "--expect-no-error",
            ],
            result1: "exit 0; `data.status` is `completed`",
            result2: "exit 0; assertion `tools: called shout` passed",
            gotcha:
              "Seeded by omp-verify init from `src/extension.ts:4`; refine after the first live drive.",
          },
        },
      },
      {
        kind: "omp-skill",
        files: {
          "hello-skill.md": {
            step1Argv: [
              "omp-verify",
              "omp",
              "prompt",
              "--run",
              "<run-id>",
              "--",
              "Read skill://hello-skill and follow it for one minimal example, then reply done.",
            ],
            step2Argv: [
              "omp-verify",
              "omp",
              "tools",
              "--run",
              "<run-id>",
              "--expect-called",
              "read",
              "--expect-args",
              '{"path":"skill://hello-skill"}',
            ],
            result1: "exit 0; `data.status` is `completed`",
            result2:
              'exit 0; assertion `tools: called read with {"path":"skill://hello-skill"}` passed',
            gotcha:
              "Seeded by omp-verify init from `SKILL.md:2`; refine after the first live drive.",
          },
        },
      },
      {
        kind: "node-cli",
        files: {
          "x.md": {
            step1Argv: [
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
            step2Argv: ["omp-verify", "evidence", "--run", "<run-id>"],
            result1: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
            result2: "exit 0; `data.summary.passed` is true",
            gotcha:
              "Assumes `x --help` exits 0; if it does not, the journey fails here (never weaken it).",
            noPathGotcha: true,
          },
        },
      },
      {
        kind: "python-cli-uv",
        files: {
          "foo.md": {
            step1Argv: [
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
            step2Argv: ["omp-verify", "evidence", "--run", "<run-id>"],
            result1: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
            result2: "exit 0; `data.summary.passed` is true",
            gotcha:
              "Assumes `foo --help` exits 0; if it does not, the journey fails here (never weaken it).",
            noPathGotcha: true,
          },
        },
      },
      {
        kind: "python-cli",
        files: {
          "foo.md": {
            step1Argv: [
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
            step2Argv: ["omp-verify", "evidence", "--run", "<run-id>"],
            result1: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
            result2: "exit 0; `data.summary.passed` is true",
            gotcha:
              "Assumes `foo --help` exits 0; if it does not, the journey fails here (never weaken it).",
            noPathGotcha: true,
          },
        },
      },
      {
        kind: "python-pytest",
        files: {
          "app.md": {
            step1Argv: [
              "omp-verify",
              "cli",
              "run",
              "--expect-exit",
              "0",
              "--",
              "python",
              "-m",
              "app.cli",
              "--help",
            ],
            step2Argv: ["omp-verify", "evidence", "--run", "<run-id>"],
            result1: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
            result2: "exit 0; `data.summary.passed` is true",
            gotcha:
              "Assumes `app --help` exits 0; if it does not, the journey fails here (never weaken it).",
            noPathGotcha: true,
          },
        },
      },
      {
        kind: "mixed",
        files: {
          "ping.md": {
            step1Argv: [
              "omp-verify",
              "omp",
              "prompt",
              "--run",
              "<run-id>",
              "--",
              "/ping",
            ],
            step2Argv: [
              "omp-verify",
              "omp",
              "state",
              "--run",
              "<run-id>",
              "--expect",
              "isSettled=true",
            ],
            result1: "exit 0; `data.status` is `completed`",
            result2: "exit 0; assertion `state: isSettled=true` passed",
            gotcha:
              "Seeded by omp-verify init from `ext/main.ts:4`; refine after the first live drive.",
          },
        },
      },
      {
        kind: "node-harnesses",
        files: {
          "h.md": {
            step1Argv: [
              "omp-verify",
              "cli",
              "run",
              "--expect-exit",
              "0",
              "--",
              "node",
              "<repo>/bin/h.mjs",
              "--help",
            ],
            step2Argv: ["omp-verify", "evidence", "--run", "<run-id>"],
            result1: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
            result2: "exit 0; `data.summary.passed` is true",
            gotcha:
              "Assumes `h --help` exits 0; if it does not, the journey fails here (never weaken it).",
            noPathGotcha: true,
          },
        },
      },
    ];

    for (const check of checks) {
      const repo = makeFixtureRepo(check.kind, join(dir, `steps-${check.kind}`));
      const init = await spawnCli(["init"], { cwd: repo, env });
      assert.equal(init.code, 0, `${check.kind}: ${init.stdout}${init.stderr}`);
      const featuresDir = join(repo, ".omp", "skills", "verify", "features");
      assert.deepEqual(
        readdirSync(featuresDir).sort(),
        ["README.md", ...Object.keys(check.files)].sort(),
        `${check.kind} seeded files`,
      );
      for (const [file, expected] of Object.entries(check.files)) {
        const parsed = parseFeatureFile(
          file,
          readFileSync(join(featuresDir, file), "utf8"),
        );
        assert.deepEqual(parsed.problems, [], `${check.kind}/${file}`);
        assert.deepEqual(parsed.steps[0]?.argv, expected.step1Argv, `${check.kind}/${file}`);
        assert.deepEqual(parsed.steps[1]?.argv, expected.step2Argv, `${check.kind}/${file}`);
        assert.equal(parsed.steps[0]?.result, expected.result1, `${check.kind}/${file}`);
        assert.equal(parsed.steps[1]?.result, expected.result2, `${check.kind}/${file}`);
        const gotchas = parsed.sections.Gotchas?.body.join("\n") ?? "";
        assert.ok(gotchas.includes(expected.gotcha), `${check.kind}/${file}: ${gotchas}`);
        if (expected.noPathGotcha) {
          assert.equal(gotchas.includes("installed on PATH"), false, `${check.kind}/${file}`);
        }
      }
    }
  });
});

test("Story 16: init without --force refuses an existing skill dir and writes nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const env = envFor(dir);
    const skillFile = join(repo, ".omp", "skills", "verify", "SKILL.md");
    const result = await spawnCli(["init"], { cwd: repo, env });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "init");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.ok((error.message as string).includes(".omp/skills/verify"), error.message as string);
    assert.equal(
      error.fix,
      "omp-verify map check (keep it) or omp-verify init --force (overwrite the files init writes)",
    );
    assert.equal(readFileSync(skillFile, "utf8"), "# Verify\n");
    assert.equal(
      existsSync(join(repo, ".omp", "skills", "verify", "config.json")),
      false,
    );
  });
});

test("Story 16: init --force overwrites init files and keeps other files under the skill dir", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const env = envFor(dir);
    const skillDir = join(repo, ".omp", "skills", "verify");
    mkdirSync(join(skillDir, "features"), { recursive: true });
    writeFileSync(join(skillDir, "features", "notes.txt"), "keep me\n");
    const result = await spawnCli(["init", "--force"], { cwd: repo, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as Record<string, unknown>;
    assert.deepEqual(data.files, [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "overwrite" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
      { path: ".omp/skills/verify/features/shout.md", action: "create" },
    ]);
    assert.equal("dryRun" in data, false);
    assert.equal("refused" in data, false);
    assert.equal(
      readFileSync(join(skillDir, "features", "notes.txt"), "utf8"),
      "keep me\n",
    );
    assert.ok(
      (data.files as Array<{ path: string }>).every(
        (file) => !file.path.endsWith("notes.txt") && !file.path.endsWith("features/notes.txt"),
      ),
    );
    assert.ok(readFileSync(join(skillDir, "SKILL.md"), "utf8").startsWith("---\nname: verify\n"));
    assert.ok(existsSync(join(skillDir, "config.json")));
  });
});

test("Story 16: init --force checks the map left on disk, not just planned files", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const env = envFor(dir);
    const skillDir = join(repo, ".omp", "skills", "verify");
    mkdirSync(join(skillDir, "features"), { recursive: true });
    writeFileSync(join(skillDir, "features", "extra.md"), "# Extra\n");
    const result = await spawnCli(["init", "--force"], { cwd: repo, env });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    const data = error.context as Record<string, unknown>;
    const mapCheck = data.mapCheck as {
      ok: boolean;
      index: { problems: Array<{ rule: string; message: string }> };
      features: Array<{ file: string; ok: boolean }>;
    };
    assert.equal(mapCheck.ok, false);
    assert.equal(mapCheck.index.problems[0]?.rule, "index-missing");
    assert.equal(
      mapCheck.index.problems[0]?.message,
      'Index does not link feature file "extra.md"',
    );
    assert.deepEqual(
      mapCheck.features.map((feature) => feature.file),
      ["extra.md", "shout.md"],
    );
    assert.equal("dryRun" in data, false);
    assert.equal("refused" in data, false);
  });
});

test("Story 13: init --dry-run reports planned files and config and leaves the repo unchanged", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const env = envFor(dir);
    const before = snapshotTree(repo);
    const result = await spawnCli(["init", "--dry-run"], { cwd: repo, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as Record<string, unknown>;
    assert.equal(data.dryRun, true);
    assert.equal(data.refused, false);
    assert.deepEqual(data.files, [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "create" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
      { path: ".omp/skills/verify/features/shout.md", action: "create" },
    ]);
    assert.deepEqual(data.config, {
      driver: { name: "omp-verify", version: "0.1.0" },
      surface: "omp-extension",
      launch: {
        extensions: ["./src/extension.ts"],
        skills: [],
        maxCostUsd: 0.5,
        maxTimeSec: 600,
      },
      proven: null,
    });
    assert.equal(mapCheckOk(data.mapCheck), true);
    assert.deepEqual(snapshotTree(repo), before);
  });
});

test("Story 13: init --dry-run on an existing skill reports refused and overwrite actions, writes nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const env = envFor(dir);
    const before = snapshotTree(repo);
    const result = await spawnCli(["init", "--dry-run"], { cwd: repo, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as Record<string, unknown>;
    assert.equal(data.dryRun, true);
    assert.equal(data.refused, true);
    assert.deepEqual(data.files, [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "overwrite" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
      { path: ".omp/skills/verify/features/shout.md", action: "create" },
    ]);
    assert.equal(mapCheckOk(data.mapCheck), true);
    assert.deepEqual(snapshotTree(repo), before);

    const forced = await spawnCli(["init", "--dry-run", "--force"], { cwd: repo, env });
    assert.equal(forced.code, 0, forced.stdout + forced.stderr);
    const forcedData = parseJsonObject(forced.stdout).data as Record<string, unknown>;
    assert.equal(forcedData.dryRun, true);
    assert.equal(forcedData.refused, false);
    assert.deepEqual(snapshotTree(repo), before);
  });
});

function makeZeroCandidateRepo(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "zero-ext", omp: { extensions: ["./src/ext.ts"] } }, null, 2)}\n`,
  );
  writeFileSync(join(dir, "src", "ext.ts"), "export default function () {}\n");
  return dir;
}

test("Story 16: zero feature candidates still writes files then exits 1 map-empty with data in context", async () => {
  await withTempDir(async (dir) => {
    const repo = makeZeroCandidateRepo(join(dir, "repo"));
    const env = envFor(dir);
    const result = await spawnCli(["init"], { cwd: repo, env });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "init");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    assert.ok((error.message as string).includes("map-empty"), error.message as string);
    const featuresDir = join(repo, ".omp", "skills", "verify", "features");
    assert.equal(
      error.fix,
      `write one feature file under ${resolve(repo)}/.omp/skills/verify/features/ following features/README.md, then run omp-verify map check`,
    );
    const data = error.context as Record<string, unknown>;
    assert.equal(data.repoRoot, resolve(repo));
    assert.equal(data.skillDir, ".omp/skills/verify");
    assert.equal(data.surface, "omp-extension");
    assert.deepEqual(data.features, []);
    assert.deepEqual(data.config, {
      driver: { name: "omp-verify", version: "0.1.0" },
      surface: "omp-extension",
      launch: {
        extensions: ["./src/ext.ts"],
        skills: [],
        maxCostUsd: 0.5,
        maxTimeSec: 600,
      },
      proven: null,
    });
    assert.deepEqual(data.files, [
      { path: ".omp/skills/verify/config.json", action: "create" },
      { path: ".omp/skills/verify/SKILL.md", action: "create" },
      { path: ".omp/skills/verify/features/README.md", action: "create" },
    ]);
    assert.equal("dryRun" in data, false);
    assert.equal("refused" in data, false);
    const mapCheck = data.mapCheck as {
      ok: boolean;
      index: { problems: Array<{ rule: string }> };
      features: unknown[];
    };
    assert.equal(mapCheck.ok, false);
    assert.equal(mapCheck.index.problems[0]?.rule, "map-empty");
    assert.deepEqual(mapCheck.features, []);

    assert.deepEqual(readdirSync(featuresDir), ["README.md"]);
    assert.ok(existsSync(join(repo, ".omp", "skills", "verify", "config.json")));
    assert.ok(existsSync(join(repo, ".omp", "skills", "verify", "SKILL.md")));
  });
});

test("Story 16: zero feature candidates under --dry-run exits 1 map-empty and writes nothing", async () => {
  await withTempDir(async (dir) => {
    const repo = makeZeroCandidateRepo(join(dir, "repo"));
    const env = envFor(dir);
    const before = snapshotTree(repo);
    const result = await spawnCli(["init", "--dry-run"], { cwd: repo, env });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    assert.ok((error.message as string).includes("map-empty"), error.message as string);
    assert.equal(
      error.fix,
      `write one feature file under ${resolve(repo)}/.omp/skills/verify/features/ following features/README.md, then run omp-verify map check`,
    );
    const data = error.context as Record<string, unknown>;
    assert.equal(data.dryRun, true);
    assert.equal(data.refused, false);
    assert.deepEqual(data.features, []);
    assert.equal(mapCheckOk(data.mapCheck), false);
    assert.deepEqual(snapshotTree(repo), before);
  });
});

test("Story 16: zero candidates matching the chosen surface exits 1 map-empty and seeds only README", async () => {
  await withTempDir(async (dir) => {
    const repo = makeZeroCandidateRepo(join(dir, "repo"));
    mkdirSync(join(repo, "bin"), { recursive: true });
    writeFileSync(join(repo, "bin", "mixed.mjs"), 'console.log("mixed");\n');
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify(
        {
          name: "zero-ext",
          omp: { extensions: ["./src/ext.ts"] },
          bin: { mixed: "bin/mixed.mjs" },
        },
        null,
        2,
      )}\n`,
    );
    const env = envFor(dir);
    const result = await spawnCli(["init", "--surface", "omp-extension"], {
      cwd: repo,
      env,
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    assert.ok((error.message as string).includes("map-empty"), error.message as string);
    const data = error.context as Record<string, unknown>;
    assert.equal(data.surface, "omp-extension");
    assert.deepEqual(data.features, []);
    const featuresDir = join(repo, ".omp", "skills", "verify", "features");
    assert.deepEqual(readdirSync(featuresDir), ["README.md"]);
  });
});

test("Story 16: --surface not detected exits 2 usage listing detected kinds with detect fix", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("mixed", join(dir, "repo"));
    const env = envFor(dir);
    for (const surface of ["python-cli", "bogus"]) {
      const result = await spawnCli(["init", "--surface", surface], { cwd: repo, env });
      assert.equal(result.code, 2, result.stdout + result.stderr);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      assert.equal(body.command, "init");
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "usage");
      const message = error.message as string;
      for (const kind of ["omp-extension", "omp-skill", "node-cli"]) {
        assert.ok(message.includes(kind), message);
      }
      assert.equal(error.fix, "omp-verify detect");
    }
    assert.equal(
      existsSync(join(repo, ".omp", "skills", "verify")),
      false,
    );
  });
});

test("Story 16: non-positive --max-cost or --max-time exits 2 usage", async () => {
  await withTempDir(async (dir) => {
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const env = envFor(dir);
    const cases = [
      ["--max-cost", "0"],
      ["--max-cost", "-1"],
      ["--max-time", "0"],
      ["--max-time", "-5"],
    ];
    for (const extra of cases) {
      const result = await spawnCli(["init", ...extra], { cwd: repo, env });
      assert.equal(result.code, 2, `${extra.join(" ")}: ${result.stdout}${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "usage");
      assert.equal(error.fix, "omp-verify init --help");
    }
    assert.equal(existsSync(join(repo, ".omp", "skills", "verify")), false);
  });
});

test("Story 16: init uses the same repo resolution and no-surface error as detect", async () => {
  await withTempDir(async (dir) => {
    const env = envFor(dir);
    const repo = makeFixtureRepo("no-marker", join(dir, "repo"));
    const result = await spawnCli(["init"], { cwd: repo, env });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "init");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.equal(
      error.message,
      `No surface marker found in ${resolve(repo)}: checked omp-extension (package.json omp.extensions or pi.extensions), omp-skill (SKILL.md or package.json omp.skills or pi.skills), node-cli (package.json bin), python-cli (pyproject.toml [project.scripts])`,
    );
    assert.equal(
      error.fix,
      "add a surface marker (package.json omp.extensions or pi.extensions, a SKILL.md, package.json bin, or pyproject.toml [project.scripts]), then run omp-verify detect",
    );
    assert.deepEqual(error.context, {
      harnesses: [
        { kind: "npm-script", path: "package.json", command: ["npm", "run", "test"] },
        { kind: "node-test", path: "package.json", command: null },
        { kind: "manual-verification", path: "docs/verification/manual.md", command: null },
      ],
      featureCandidates: [],
    });

    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    const missing = await spawnCli(["init", "--repo", "missing-repo"], {
      cwd: outside,
      env,
    });
    assert.equal(missing.code, 2, missing.stdout + missing.stderr);
    const missingError = (parseJsonObject(missing.stdout).error ?? {}) as Record<string, unknown>;
    assert.equal(missingError.code, "precondition");
    assert.ok(
      (missingError.message as string).includes(resolve(outside, "missing-repo")),
    );
    assert.equal(missingError.fix, "omp-verify detect --repo <path to a git checkout>");
  });
});

test("Story 16: init --help lists every option with descriptions and the exact --dry-run text", async () => {
  await withTempDir(async (dir) => {
    const env = envFor(dir);
    const result = await spawnCli(["init", "--help"], { cwd: dir, env });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(
      data.summary,
      "Write a repo's verify skill: pinned config, SKILL.md and a seeded feature map.",
    );
    assert.ok((data.usage as string).startsWith("omp-verify init"));
    const options = data.options as Array<Record<string, unknown>>;
    const expectedNames = [
      "--repo",
      "--surface",
      "--model",
      "--thinking",
      "--max-cost",
      "--max-time",
      "--force",
      "--dry-run",
    ];
    for (const name of expectedNames) {
      const option = options.find((entry) => entry.name === name);
      assert.ok(option, `option ${name} listed`);
      assert.equal(typeof option.description, "string");
      assert.ok((option.description as string).length > 0, `description for ${name}`);
    }
    const dryRun = options.find((entry) => entry.name === "--dry-run");
    assert.equal(
      dryRun?.description,
      "Print the files and config init would write; write nothing",
    );
    const examples = data.examples as string[];
    assert.ok(Array.isArray(examples) && examples.length >= 1);
    assert.ok(examples.every((example) => example.startsWith("omp-verify init")));
  });
});

test("Story 16: node-cli with two bins seeds the second bin through the PATH fallback", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "bin"), { recursive: true });
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "two", bin: { x: "bin/x.js", y: "bin/y.js" } }, null, 2)}\n`,
    );
    writeFileSync(join(repo, "bin", "x.js"), 'console.log("x");\n');
    writeFileSync(join(repo, "bin", "y.js"), 'console.log("y");\n');
    const env = envFor(dir);
    const init = await spawnCli(["init"], { cwd: repo, env });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const body = parseJsonObject(init.stdout);
    const data = body.data as Record<string, unknown>;
    assert.deepEqual(data.features, ["x", "y"]);
    assert.deepEqual(data.config, {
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
    const featuresDir = join(repo, ".omp", "skills", "verify", "features");
    const x = parseFeatureFile("x.md", readFileSync(join(featuresDir, "x.md"), "utf8"));
    const y = parseFeatureFile("y.md", readFileSync(join(featuresDir, "y.md"), "utf8"));
    assert.deepEqual(x.problems, []);
    assert.deepEqual(y.problems, []);
    assert.deepEqual(x.steps[0]?.argv, [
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
    assert.deepEqual(y.steps[0]?.argv, [
      "omp-verify",
      "cli",
      "run",
      "--expect-exit",
      "0",
      "--",
      "y",
      "--help",
    ]);
    const xGotchas = x.sections.Gotchas?.body.join("\n") ?? "";
    const yGotchas = y.sections.Gotchas?.body.join("\n") ?? "";
    assert.equal(xGotchas.includes("installed on PATH"), false);
    assert.ok(
      yGotchas.includes(
        "Assumes `y` is installed on PATH; if it is not, the journey fails here (never weaken it).",
      ),
      yGotchas,
    );
    const mapCheck = await spawnCli(["map", "check"], { cwd: repo, env });
    assert.equal(mapCheck.code, 0, mapCheck.stdout + mapCheck.stderr);
  });
});
