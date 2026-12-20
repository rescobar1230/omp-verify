import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  baseEnv,
  FAKE_OMP_BIN,
  makeTempGitRepo,
  parseJsonObject,
  spawnCli,
  withTempDir,
  writeConfig,
} from "../helpers.ts";

test("Story 23: mismatched config pin is refused naming both versions and an upgrade fix", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });
    const configPath = writeConfig(repo, {
      driver: { name: "omp-verify", version: "0.0.9" },
    });

    const result = await spawnCli(["doctor"], {
      cwd: nested,
      env: baseEnv(home),
    });
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.equal(error.message, "config pins 0.0.9, driver is 0.1.0");
    assert.equal(typeof error.fix, "string");
    assert.ok((error.fix as string).includes("npm install -g omp-verify@0.0.9"));
    assert.ok((error.fix as string).includes(configPath));
    assert.equal(result.stdout.trim().split("\n").length, 1);
  });
});

test("Story 23: equal config pin passes the check and reaches dispatch", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    writeConfig(repo, { driver: { name: "omp-verify", version: "0.1.0" } });

    const result = await spawnCli(["doctor"], {
      cwd: repo,
      env: { ...baseEnv(home), OMP_VERIFY_OMP_BIN: FAKE_OMP_BIN },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "doctor");
    const data = body.data as Record<string, unknown>;
    const checks = data.checks as Array<Record<string, unknown>>;
    assert.ok(checks.some((check) => check.name === "omp" && check.ok === true));
  });
});

test("Story 23: no config found skips the pin check and reaches dispatch", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));

    const result = await spawnCli(["doctor"], {
      cwd: repo,
      env: { ...baseEnv(home), OMP_VERIFY_OMP_BIN: FAKE_OMP_BIN },
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "doctor");
    const data = body.data as Record<string, unknown>;
    const checks = data.checks as Array<Record<string, unknown>>;
    assert.ok(checks.some((check) => check.name === "omp" && check.ok === true));
  });
});

test("Story 23: invalid JSON config exits 2 precondition naming the file and field", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const configPath = writeConfig(repo, "{ not valid json");

    const result = await spawnCli(["doctor"], {
      cwd: repo,
      env: baseEnv(home),
    });
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.ok((error.message as string).includes(configPath));
    assert.ok((error.message as string).includes("driver.version"));
    assert.ok((error.fix as string).includes("omp-verify"));
  });
});

test("Story 23: config missing driver.version exits 2 precondition naming the file and field", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const configPath = writeConfig(repo, {
      driver: { name: "omp-verify" },
    });

    const result = await spawnCli(["doctor"], {
      cwd: repo,
      env: baseEnv(home),
    });
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.ok((error.message as string).includes(configPath));
    assert.ok((error.message as string).includes("driver.version"));
    assert.ok((error.fix as string).includes("omp-verify"));
  });
});

test("Story 23: explicit --config path loads that config file", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    writeConfig(repo, { driver: { name: "omp-verify", version: "0.1.0" } });
    const customPath = join(dir, "custom-config.json");
    writeFileSync(
      customPath,
      JSON.stringify({ driver: { name: "omp-verify", version: "0.0.9" } }),
    );

    const result = await spawnCli(
      ["--config", relative(repo, customPath), "doctor"],
      { cwd: repo, env: baseEnv(home) },
    );
    assert.equal(result.code, 2, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "precondition");
    assert.equal(error.message, "config pins 0.0.9, driver is 0.1.0");
    assert.ok((error.fix as string).includes(customPath));
  });
});

test("Story 23: help and version bypass config loading under a mismatched pin and broken config", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const env = baseEnv(home);
    const configPath = writeConfig(repo, {
      driver: { name: "omp-verify", version: "0.0.9" },
    });

    for (const args of [["--help"], ["version"], ["doctor", "--help"]]) {
      const result = await spawnCli(args, { cwd: repo, env });
      assert.equal(result.code, 0, `args ${args.join(" ")}: ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, true);
    }

    writeFileSync(configPath, "{ broken json");
    for (const args of [["--help"], ["version"]]) {
      const result = await spawnCli(args, { cwd: repo, env });
      assert.equal(result.code, 0, `args ${args.join(" ")}: ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, true);
    }
  });
});
