import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  makeTempGitRepo,
  parseJsonObject,
  spawnCli,
  withTempDir,
  writeConfig,
} from "../helpers.ts";
import type { MapRule } from "../../src/core/feature-map.ts";
import {
  INVALID_MAPS,
  VALID_FAREWELL_CLI,
  VALID_GREETING_CLI,
  VALID_MAP,
  writeMap,
} from "../fixtures/maps.ts";

function testEnv(dir: string): NodeJS.ProcessEnv {
  return {
    OMP_VERIFY_HOME: join(dir, "home"),
    OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
  };
}

test("Story 18: map check passes the valid sample map via --map resolved against cwd", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const mapDir = join(repo, ".omp", "skills", "verify", "features");
    writeMap(mapDir, VALID_MAP);

    const result = await spawnCli(
      ["map", "check", "--map", ".omp/skills/verify/features"],
      { cwd: repo, env: testEnv(dir) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "map check");
    assert.deepEqual(body.data, {
      mapDir,
      index: { path: "README.md", ok: true, problems: [] },
      features: [
        {
          file: "farewell-cli.md",
          id: "farewell-cli",
          title: "Farewell CLI",
          ok: true,
          problems: [],
        },
        {
          file: "greeting-cli.md",
          id: "greeting-cli",
          title: "Greeting CLI",
          ok: true,
          problems: [],
        },
      ],
      ok: true,
    });
    assert.equal(result.stdout.trim().split("\n").length, 1);
  });
});

test("Story 18: map check is read-only and leaves the map listing and mtimes unchanged", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const mapDir = join(repo, "features");
    writeMap(mapDir, VALID_MAP);
    const snapshot = (): { listing: string[]; mtimes: Record<string, number> } => {
      const listing = readdirSync(mapDir).sort();
      const mtimes: Record<string, number> = {
        ".": statSync(mapDir).mtimeMs,
      };
      for (const name of listing) {
        mtimes[name] = statSync(join(mapDir, name)).mtimeMs;
      }
      return { listing, mtimes };
    };
    const before = snapshot();

    const result = await spawnCli(["map", "check", "--map", "features"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(snapshot(), before);
  });
});

test("Story 18: map check --help lists --map, an example and the contract summary", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["map", "check", "--help"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(
      data.summary,
      "Check a repo's feature map against the feature-map contract.",
    );
    const options = data.options as Array<Record<string, unknown>>;
    assert.ok(options.some((option) => option.name === "--map"));
    const examples = data.examples as string[];
    assert.ok(Array.isArray(examples) && examples.length >= 1);
    assert.ok(examples.every((example) => example.startsWith("omp-verify map check")));
  });
});

test("Story 14: map check refuses a mismatched config pin before checking the map", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const configPath = writeConfig(repo, {
      driver: { name: "omp-verify", version: "0.0.9" },
    });
    const result = await spawnCli(["map", "check"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.equal(error.message, "config pins 0.0.9, driver is 0.1.0");
    assert.ok((error.fix as string).includes("npm install -g omp-verify@0.0.9"));
    assert.ok((error.fix as string).includes(configPath));
    assert.equal("context" in error, false);
  });
});

test("Story 18: map check defaults to features beside the discovered config.json", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    writeConfig(repo, { driver: { name: "omp-verify", version: "0.1.0" } });
    const mapDir = join(repo, ".omp", "skills", "verify", "features");
    writeMap(mapDir, VALID_MAP);
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });

    const result = await spawnCli(["map", "check"], {
      cwd: nested,
      env: testEnv(dir),
    });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as Record<string, unknown>;
    assert.equal(data.mapDir, mapDir);
    assert.equal(data.ok, true);
  });
});

test("Story 14: map check with no config and no --map exits 2 naming cwd and the init fix", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["map", "check"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.equal(error.message, `No verify skill found from ${repo}`);
    assert.equal(error.fix, "omp-verify init");
  });
});

test("Story 14: map check exits 2 precondition naming a missing map directory or README with the init --force fix", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const missingDir = join(repo, "missing-map");
    const dirResult = await spawnCli(["map", "check", "--map", "missing-map"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(dirResult.code, 2, dirResult.stderr);
    const dirBody = parseJsonObject(dirResult.stdout);
    const dirError = dirBody.error as Record<string, unknown>;
    assert.equal(dirError.code, "precondition");
    assert.ok((dirError.message as string).includes(missingDir));
    assert.ok((dirError.fix as string).includes("omp-verify init --force"));

    const mapDir = join(repo, "features");
    mkdirSync(mapDir, { recursive: true });
    const readmeResult = await spawnCli(["map", "check", "--map", "features"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(readmeResult.code, 2, readmeResult.stderr);
    const readmeBody = parseJsonObject(readmeResult.stdout);
    const readmeError = readmeBody.error as Record<string, unknown>;
    assert.equal(readmeError.code, "precondition");
    assert.ok(
      (readmeError.message as string).includes(join(mapDir, "README.md")),
    );
    assert.ok((readmeError.fix as string).includes("omp-verify init --force"));
  });
});

test("Story 18: map check reports every rule as exit 1 check_failed with the problem line in context and a matching fix", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const cases: Array<{
      name: string;
      files: Record<string, string>;
      file: string;
      rule: string;
      line: number;
    }> = [
      {
        name: "map-empty",
        files: { "README.md": "# Features\n" },
        file: "README.md",
        rule: "map-empty",
        line: 1,
      },
      {
        name: "index-missing",
        files: {
          "README.md": "# Features\n\n- [Greeting CLI](greeting-cli.md)\n",
          "greeting-cli.md": VALID_GREETING_CLI,
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "README.md",
        rule: "index-missing",
        line: 1,
      },
      {
        name: "index-dead",
        files: {
          "README.md": `${VALID_MAP["README.md"] ?? ""}- [Gone](gone.md)\n`,
          "greeting-cli.md": VALID_GREETING_CLI,
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "README.md",
        rule: "index-dead",
        line: 5,
      },
      {
        name: "index-duplicate",
        files: {
          "README.md": `# Features\n\n- [Greeting CLI](greeting-cli.md)\n- [Again](greeting-cli.md)\n- [Farewell CLI](farewell-cli.md)\n`,
          "greeting-cli.md": VALID_GREETING_CLI,
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "README.md",
        rule: "index-duplicate",
        line: 4,
      },
      {
        name: "file-name",
        files: {
          "README.md": "# Features\n\n- [Bad](Bad_Name.md)\n",
          "Bad_Name.md": VALID_GREETING_CLI,
        },
        file: "Bad_Name.md",
        rule: "file-name",
        line: 1,
      },
      {
        name: "h1-missing",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace("# Greeting CLI", "Greeting CLI"),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "h1-missing",
        line: 1,
      },
      {
        name: "summary-missing",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "Prints a greeting for a user name.\n\n",
            "",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "summary-missing",
        line: 2,
      },
      {
        name: "h2-sections-missing-gotchas",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "\n## Gotchas\n\n- None.\n",
            "\n",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "h2-sections",
        line: 1,
      },
      {
        name: "h2-sections-out-of-order",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": `# Greeting CLI
Summary.

## Gotchas
- none

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do it
  - Command: \`omp-verify version\`
  - Result: ok
`,
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "h2-sections",
        line: 4,
      },
      {
        name: "h2-sections-extra",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": `# Greeting CLI
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do it
  - Command: \`omp-verify version\`
  - Result: ok

## Extra
- noise

## Gotchas
- none
`,
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "h2-sections",
        line: 17,
      },
      {
        name: "section-empty",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "## Gotchas\n\n- None.\n",
            "## Gotchas\n\n\n",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "section-empty",
        line: 24,
      },
      {
        name: "subfeatures-bullets",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "- greet a user",
            "* greet a user",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "subfeatures-bullets",
        line: 5,
      },
      {
        name: "preconditions-first",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "- Preconditions:\n  - A scratch directory is available\n",
            "",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "preconditions-first",
        line: 15,
      },
      {
        name: "steps-missing",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "- Step 1: Create a scratch run\n  - Command: `omp-verify cli run -- <repo>/bin/greet.js ada`\n  - Result: Prints Hello, ada.\n- Step 2: Read the evidence\n  - Command: `omp-verify evidence --run <run-id>`\n  - Result: Shows passed true.\n",
            "",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "steps-missing",
        line: 13,
      },
      {
        name: "step-label",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "Step 2: Read the evidence",
            "Read the evidence",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-label",
        line: 20,
      },
      {
        name: "step-order",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "Step 2: Read the evidence",
            "Step 3: Read the evidence",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-order",
        line: 20,
      },
      {
        name: "step-command-missing",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "  - Command: `omp-verify evidence --run <run-id>`\n",
            "",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-command",
        line: 20,
      },
      {
        name: "step-command-not-omp-verify",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "`omp-verify evidence --run <run-id>`",
            "`node run.js`",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-command",
        line: 21,
      },
      {
        name: "step-placeholder",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "`omp-verify evidence --run <run-id>`",
            "`omp-verify evidence --run <other>`",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-placeholder",
        line: 21,
      },
      {
        name: "step-result",
        files: {
          "README.md": VALID_MAP["README.md"] ?? "",
          "greeting-cli.md": VALID_GREETING_CLI.replace(
            "  - Result: Shows passed true.",
            "  - Result:",
          ),
          "farewell-cli.md": VALID_FAREWELL_CLI,
        },
        file: "greeting-cli.md",
        rule: "step-result",
        line: 22,
      },
    ];

    for (const fixture of cases) {
      const mapDir = join(dir, "cases", fixture.name);
      writeMap(mapDir, fixture.files);
      const result = await spawnCli(["map", "check", "--map", mapDir], {
        cwd: repo,
        env: testEnv(dir),
      });
      assert.equal(result.code, 1, `${fixture.name}: ${result.stdout} ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false, fixture.name);
      assert.equal(body.command, "map check", fixture.name);
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "check_failed", fixture.name);
      const context = error.context as Record<string, unknown>;
      assert.equal(context.mapDir, mapDir, fixture.name);
      assert.equal(context.ok, false, fixture.name);
      const index = context.index as { path: string; ok: boolean; problems: Array<Record<string, unknown>> };
      const features = context.features as Array<{
        file: string;
        ok: boolean;
        problems: Array<Record<string, unknown>>;
      }>;
      const problem =
        fixture.file === "README.md"
          ? index.problems.find(
              (entry) => entry.rule === fixture.rule && entry.line === fixture.line,
            )
          : features
              .find((feature) => feature.file === fixture.file)
              ?.problems.find(
                (entry) => entry.rule === fixture.rule && entry.line === fixture.line,
              );
      assert.ok(problem, `${fixture.name}: missing ${fixture.rule} at ${fixture.file}:${fixture.line}`);
      assert.equal(
        error.fix,
        `${mapDir}/${fixture.file}:${fixture.line}: ${problem.message}`,
        fixture.name,
      );
      const totalProblems =
        index.problems.length +
        features.reduce((sum, feature) => sum + feature.problems.length, 0);
      assert.equal(totalProblems, 1, `${fixture.name}: unexpected extra problems`);
    }
  });
});

test("Story 18: map check orders context problems index first then features by file and names the first in error.fix", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));

    const indexFirstDir = join(dir, "index-first");
    writeMap(indexFirstDir, {
      "README.md": "# Features\n\n- [Zeta](zeta.md)\n",
      "alpha.md": VALID_GREETING_CLI,
      "zeta.md": VALID_FAREWELL_CLI,
    });
    const indexFirst = await spawnCli(
      ["map", "check", "--map", indexFirstDir],
      { cwd: repo, env: testEnv(dir) },
    );
    assert.equal(indexFirst.code, 1, indexFirst.stderr);
    const indexBody = parseJsonObject(indexFirst.stdout);
    const indexError = indexBody.error as Record<string, unknown>;
    const indexContext = indexError.context as {
      index: { problems: Array<{ line: number; message: string }> };
    };
    assert.equal(indexContext.index.problems.length, 1);
    assert.equal(
      indexError.fix,
      `${indexFirstDir}/README.md:1: ${indexContext.index.problems[0]?.message}`,
    );

    const featureFirstDir = join(dir, "feature-first");
    writeMap(featureFirstDir, {
      "README.md": "# Features\n\n- [Zeta](zeta.md)\n- [Alpha](alpha.md)\n",
      "zeta.md": VALID_FAREWELL_CLI.replace(
        "## Gotchas\n\n- None.\n",
        "## Gotchas\n\n\n",
      ),
      "alpha.md": VALID_GREETING_CLI.replace("# Greeting CLI", "Greeting CLI"),
    });
    const featureFirst = await spawnCli(
      ["map", "check", "--map", featureFirstDir],
      { cwd: repo, env: testEnv(dir) },
    );
    assert.equal(featureFirst.code, 1, featureFirst.stderr);
    const featureBody = parseJsonObject(featureFirst.stdout);
    const featureError = featureBody.error as Record<string, unknown>;
    const featureContext = featureError.context as {
      features: Array<{
        file: string;
        title: string | null;
        ok: boolean;
        problems: Array<{ rule: string; line: number; message: string }>;
      }>;
    };
    assert.deepEqual(
      featureContext.features.map((feature) => feature.file),
      ["alpha.md", "zeta.md"],
    );
    assert.equal(featureContext.features[0]?.problems[0]?.rule, "h1-missing");
    assert.equal(featureContext.features[0]?.problems[0]?.line, 1);
    assert.equal(
      featureError.fix,
      `${featureFirstDir}/alpha.md:1: ${featureContext.features[0]?.problems[0]?.message}`,
    );
  });
});

test("Story 15/18: every MapRule fixture is reported by map check and tagged in map check --help notes", async () => {
  await withTempDir(async (dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const help = await spawnCli(["map", "check", "--help"], {
      cwd: repo,
      env: testEnv(dir),
    });
    assert.equal(help.code, 0, help.stderr);
    const helpData = parseJsonObject(help.stdout).data as Record<string, unknown>;
    const notes = helpData.notes;
    assert.ok(
      Array.isArray(notes) && notes.length > 0,
      "map check --help data.notes must be a non-empty array",
    );
    const noteLines = notes.filter((line): line is string => typeof line === "string");

    for (const [rule, files] of Object.entries(INVALID_MAPS) as Array<
      [MapRule, Record<string, string>]
    >) {
      const mapDir = join(dir, "rules", rule);
      writeMap(mapDir, files);
      const result = await spawnCli(["map", "check", "--map", mapDir], {
        cwd: repo,
        env: testEnv(dir),
      });
      assert.equal(result.code, 1, `${rule}: ${result.stdout} ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "check_failed", rule);
      const context = error.context as {
        index: { problems: Array<{ rule: string }> };
        features: Array<{ problems: Array<{ rule: string }> }>;
      };
      const reported = new Set<string>([
        ...context.index.problems.map((problem) => problem.rule),
        ...context.features.flatMap((feature) =>
          feature.problems.map((problem) => problem.rule),
        ),
      ]);
      assert.ok(
        reported.has(rule),
        `${rule}: fixture did not report ${rule}; reported [${[...reported].join(", ")}]`,
      );
      assert.ok(
        noteLines.some((line) => line.includes(`(${rule})`)),
        `${rule}: map check --help notes have no line tagged (${rule})`,
      );
    }
  });
});