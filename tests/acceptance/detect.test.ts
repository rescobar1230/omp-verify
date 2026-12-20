import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJsonObject, spawnCli, withTempDir } from "../helpers.ts";
import { makeFixtureRepo } from "../fixtures/repos.ts";

test("Story 16: omp-extension fixture reports extension surface, tool candidate line and driver run", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "detect");
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "omp-extension", markers: ["package.json"] },
      others: [],
      run: { command: ["omp-verify", "omp", "launch"], source: "driver" },
      extensions: ["./src/extension.ts"],
      skills: [],
      harnesses: [],
      featureCandidates: [
        {
          id: "shout",
          title: "shout",
          kind: "tool",
          source: { path: "src/extension.ts", line: 4 },
        },
      ],
      existingSkill: null,
    });
    assert.equal(result.stdout.trim().split("\n").length, 1);
  });
});

test("Story 16: node-cli fixture reports node surface, run command and bin candidate", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("node-cli", join(dir, "repo"));
    const result = await spawnCli(["detect", "--repo", repo], {
      cwd: dir,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "node-cli", markers: ["package.json"] },
      others: [],
      run: { command: ["node", "bin/x.js"], source: "package.json#bin.x" },
      extensions: [],
      skills: [],
      harnesses: [],
      featureCandidates: [
        {
          id: "x",
          title: "x",
          kind: "bin",
          source: { path: "package.json", line: 4 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: python-cli fixture with uv.lock runs uv run and reports script candidate", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("python-cli-uv", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "python-cli", markers: ["pyproject.toml"] },
      others: [],
      run: { command: ["uv", "run", "foo"], source: "pyproject.toml#project.scripts.foo" },
      extensions: [],
      skills: [],
      harnesses: [],
      featureCandidates: [
        {
          id: "foo",
          title: "foo",
          kind: "script",
          source: { path: "pyproject.toml", line: 6 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: python-cli fixture without uv.lock runs python -m and reports script candidate", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("python-cli", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "python-cli", markers: ["pyproject.toml"] },
      others: [],
      run: { command: ["python", "-m", "pkg.mod"], source: "pyproject.toml#project.scripts.foo" },
      extensions: [],
      skills: [],
      harnesses: [],
      featureCandidates: [
        {
          id: "foo",
          title: "foo",
          kind: "script",
          source: { path: "pyproject.toml", line: 6 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: root omp-skill fixture reports skill surface, skills list and skill candidate", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("omp-skill", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "omp-skill", markers: ["SKILL.md"] },
      others: [],
      run: { command: ["omp-verify", "omp", "launch"], source: "driver" },
      extensions: [],
      skills: ["."],
      harnesses: [],
      featureCandidates: [
        {
          id: "hello-skill",
          title: "hello-skill",
          kind: "skill",
          source: { path: "SKILL.md", line: 2 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: extension surface wins and others keep precedence order in a mixed repo", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("mixed", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "omp-extension", markers: ["package.json"] },
      others: [
        { kind: "omp-skill", markers: ["package.json", "skills/help/SKILL.md"] },
        { kind: "node-cli", markers: ["package.json"] },
      ],
      run: { command: ["omp-verify", "omp", "launch"], source: "driver" },
      extensions: ["./ext/main.ts"],
      skills: ["skills/help"],
      harnesses: [],
      featureCandidates: [
        {
          id: "ping",
          title: "ping",
          kind: "command",
          source: { path: "ext/main.ts", line: 4 },
        },
        {
          id: "help",
          title: "help",
          kind: "skill",
          source: { path: "skills/help/SKILL.md", line: 2 },
        },
        {
          id: "mixed",
          title: "mixed",
          kind: "bin",
          source: { path: "package.json", line: 8 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: node harnesses and manual verification are reported", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("node-harnesses", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "node-cli", markers: ["package.json"] },
      others: [],
      run: { command: ["node", "bin/h.mjs"], source: "package.json#bin.h" },
      extensions: [],
      skills: [],
      harnesses: [
        { kind: "npm-script", path: "package.json", command: ["npm", "run", "test"] },
        { kind: "npm-script", path: "package.json", command: ["npm", "run", "check"] },
        { kind: "node-test", path: "package.json", command: null },
        { kind: "vitest", path: "package.json", command: null },
        { kind: "jest", path: "package.json", command: null },
        { kind: "manual-verification", path: "docs/verification/manual.md", command: null },
      ],
      featureCandidates: [
        {
          id: "h",
          title: "h",
          kind: "bin",
          source: { path: "package.json", line: 4 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: python pytest harness is reported from pyproject", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("python-pytest", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "python-cli", markers: ["pyproject.toml"] },
      others: [],
      run: { command: ["python", "-m", "app.cli"], source: "pyproject.toml#project.scripts.app" },
      extensions: [],
      skills: [],
      harnesses: [{ kind: "pytest", path: "pyproject.toml", command: null }],
      featureCandidates: [
        {
          id: "app",
          title: "app",
          kind: "script",
          source: { path: "pyproject.toml", line: 6 },
        },
      ],
      existingSkill: null,
    });
  });
});

test("Story 16: repo with no surface marker exits 2 naming marker kinds with partial detection context", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("no-marker", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "detect");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    const message = error.message as string;
    for (const kind of ["omp-extension", "omp-skill", "node-cli", "python-cli"]) {
      assert.ok(message.includes(kind), `message names ${kind}: ${message}`);
    }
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
  });
});

test("Story 16: detect resolves --repo or nearest git ancestor and refuses missing repo paths", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const env = { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles };
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });

    const nestedResult = await spawnCli(["detect"], { cwd: nested, env });
    assert.equal(nestedResult.code, 0, nestedResult.stdout + nestedResult.stderr);
    const nestedData = parseJsonObject(nestedResult.stdout).data as Record<string, unknown>;
    assert.equal(nestedData.repoRoot, resolve(repo));

    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    const noGit = await spawnCli(["detect"], { cwd: outside, env });
    assert.equal(noGit.code, 2, noGit.stdout + noGit.stderr);
    const noGitBody = parseJsonObject(noGit.stdout);
    assert.equal(noGitBody.ok, false);
    assert.equal(noGitBody.command, "detect");
    const noGitError = noGitBody.error as Record<string, unknown>;
    assert.equal(noGitError.code, "precondition");
    assert.ok((noGitError.message as string).includes(outside));
    assert.equal(noGitError.fix, "omp-verify detect --repo <path to a git checkout>");

    const explicit = await spawnCli(["detect", "--repo", repo], { cwd: outside, env });
    assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr);
    const explicitData = parseJsonObject(explicit.stdout).data as Record<string, unknown>;
    assert.equal(explicitData.repoRoot, resolve(repo));

    const missing = await spawnCli(["detect", "--repo", "missing-repo"], {
      cwd: outside,
      env,
    });
    assert.equal(missing.code, 2, missing.stdout + missing.stderr);
    const missingBody = parseJsonObject(missing.stdout);
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.command, "detect");
    const missingError = missingBody.error as Record<string, unknown>;
    assert.equal(missingError.code, "precondition");
    assert.ok(
      (missingError.message as string).includes(resolve(outside, "missing-repo")),
    );
  });
});

test("Story 16: existing verify skill directory is reported and detection still runs", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body.data, {
      repoRoot: resolve(repo),
      surface: { kind: "omp-extension", markers: ["package.json"] },
      others: [],
      run: { command: ["omp-verify", "omp", "launch"], source: "driver" },
      extensions: ["./src/extension.ts"],
      skills: [],
      harnesses: [],
      featureCandidates: [
        {
          id: "shout",
          title: "shout",
          kind: "tool",
          source: { path: "src/extension.ts", line: 4 },
        },
      ],
      existingSkill: ".omp/skills/verify",
    });
  });
});

test("Story 16: detect leaves fixture file listing and mtimes unchanged", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("existing-skill", join(dir, "repo"));
    const snapshot = (root: string): Record<string, { mtimeMs: number; size: number }> => {
      const entries: Record<string, { mtimeMs: number; size: number }> = {};
      const walk = (current: string, prefix: string): void => {
        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        )) {
          const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          const full = join(current, entry.name);
          const stat = statSync(full);
          entries[rel] = { mtimeMs: stat.mtimeMs, size: stat.size };
          if (entry.isDirectory()) {
            walk(full, rel);
          }
        }
      };
      walk(root, "");
      return entries;
    };
    const before = snapshot(repo);
    const result = await spawnCli(["detect"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(snapshot(repo), before);
  });
});

test("Story 15: detect --help lists --repo, an example and its summary", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const profiles = join(dir, "profiles");
    const repo = makeFixtureRepo("omp-extension", join(dir, "repo"));
    const result = await spawnCli(["detect", "--help"], {
      cwd: repo,
      env: { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(
      data.summary,
      "Inspect a repo and report its surface, run command, harnesses and feature candidates.",
    );
    assert.ok((data.usage as string).startsWith("omp-verify detect"));
    const options = data.options as Array<Record<string, unknown>>;
    const repoOption = options.find((option) => option.name === "--repo");
    assert.ok(repoOption);
    assert.equal(repoOption.type, "string");
    assert.equal(typeof repoOption.description, "string");
    const examples = data.examples as string[];
    assert.ok(Array.isArray(examples) && examples.length >= 1);
    assert.ok(examples.some((example) => example.startsWith("omp-verify detect")));
  });
});
