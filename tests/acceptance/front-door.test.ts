import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  baseEnv,
  BIN_PATH,
  FAKE_OMP_BIN,
  makeTempGitRepo,
  parseJsonObject,
  spawnCli,
  withTempDir,
} from "../helpers.ts";

test("Story 15: omp-verify with no arguments and --help print the top-level help object", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const env = baseEnv(home);

    for (const args of [[], ["--help"]]) {
      const result = await spawnCli(args, { cwd: repo, env });
      assert.equal(result.code, 0, `exit code for ${JSON.stringify(args)}: ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, true);
      assert.equal(body.command, "help");
      const data = body.data as Record<string, unknown>;
      assert.equal(typeof data.usage, "string");
      assert.ok((data.usage as string).includes("omp-verify"));
      assert.equal(typeof data.summary, "string");
      assert.ok((data.summary as string).length > 0);
      const subcommands = data.subcommands as Array<Record<string, unknown>>;
      assert.deepEqual(
        subcommands.map((s) => s.name),
        ["omp", "cli", "doctor", "evidence", "cleanup", "detect", "init", "map", "proof", "maintain", "version"],
      );
      for (const sub of subcommands) {
        assert.equal(typeof sub.summary, "string");
        assert.ok((sub.summary as string).length > 0);
        assert.ok(!(sub.summary as string).includes("\n"));
        assert.deepEqual(Object.keys(sub).sort(), ["name", "summary"]);
      }
      const options = data.options as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(options));
      assert.ok(options.every((o) => o.name === "--config" || o.name === "--help"));
      const examples = data.examples as unknown[];
      assert.ok(Array.isArray(examples) && examples.length >= 1);
      assert.ok(examples.every((e) => typeof e === "string" && e.startsWith("omp-verify")));
      assert.equal(result.stdout.trim().split("\n").length, 1);
    }
  });
});

test("Story 15: omp-verify version prints the driver version envelope", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["version"], { cwd: repo, env: baseEnv(home) });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body, {
      ok: true,
      command: "version",
      data: { version: "0.1.0" },
    });
    assert.equal(result.stdout.trim().split("\n").length, 1);
  });
});

test("Story 15: omp-verify doctor --help prints doctor group help with no subcommands", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["doctor", "--help"], {
      cwd: repo,
      env: baseEnv(home),
    });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(typeof data.usage, "string");
    assert.ok((data.usage as string).startsWith("omp-verify doctor"));
    assert.equal(typeof data.summary, "string");
    assert.ok((data.summary as string).length > 0);
    assert.deepEqual(data.subcommands, []);
    assert.ok(Array.isArray(data.examples) && data.examples.length >= 1);
    assert.ok(
      (data.examples as string[]).every((e) => e.startsWith("omp-verify doctor")),
    );
    assert.ok(Array.isArray(data.options));
  });
});

test("Story 15: omp-verify version --help prints command help with typed options and examples", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["version", "--help"], {
      cwd: repo,
      env: baseEnv(home),
    });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "help");
    const data = body.data as Record<string, unknown>;
    assert.equal(data.usage, "omp-verify version [options]");
    assert.equal(typeof data.summary, "string");
    assert.ok((data.summary as string).length > 0);
    assert.deepEqual(data.subcommands, []);
    assert.ok(Array.isArray(data.examples));
    assert.ok((data.examples as string[]).includes("omp-verify version"));
    const options = data.options as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(options) && options.length > 0);
    for (const option of options) {
      assert.equal(typeof option.name, "string");
      assert.ok((option.name as string).startsWith("--"));
      assert.ok(["string", "number", "boolean", "string[]"].includes(option.type as string));
      assert.ok(Object.hasOwn(option, "default"));
      assert.equal(typeof option.description, "string");
      assert.ok((option.description as string).length > 0);
    }
    const helpOption = options.find((o) => o.name === "--help");
    assert.ok(helpOption);
    assert.equal(helpOption.type, "boolean");
    assert.equal(helpOption.default, false);
    const configOption = options.find((o) => o.name === "--config");
    assert.ok(configOption);
    assert.equal(configOption.type, "string");
  });
});

test("Story 14: unknown command exits 2 with a usage error naming the token and the help fix", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const result = await spawnCli(["bogus"], {
      cwd: repo,
      env: baseEnv(home),
    });
    assert.equal(result.code, 2);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(typeof body.command, "string");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.equal(typeof error.message, "string");
    assert.ok((error.message as string).includes("bogus"));
    assert.equal(typeof error.fix, "string");
    assert.ok((error.fix as string).includes("--help"));
    assert.equal(error.fix, "omp-verify --help");
    assert.equal(result.stdout.trim().split("\n").length, 1);
  });
});

test("Story 14: unknown option exits 2 with a usage error naming the token and nearest level help fix", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const env = baseEnv(home);
    const cases: Array<{ args: string[]; fix: string }> = [
      { args: ["--bogus"], fix: "omp-verify --help" },
      { args: ["doctor", "--bogus"], fix: "omp-verify doctor --help" },
    ];
    for (const { args, fix } of cases) {
      const result = await spawnCli(args, { cwd: repo, env });
      assert.equal(result.code, 2, `exit code for ${args.join(" ")}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "usage");
      assert.equal(typeof error.message, "string");
      assert.ok((error.message as string).includes("--bogus"));
      assert.ok((error.message as string).toLowerCase().includes("option"));
      assert.equal(error.fix, fix);
      assert.equal(result.stdout.trim().split("\n").length, 1);
    }
  });
});

test("Story 14: error envelope command is the resolved command path, never raw argv", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    writeFileSync(
      join(repo, "cfg.json"),
      JSON.stringify({ driver: { name: "omp-verify", version: "0.1.0" } }),
    );
    const env = { ...baseEnv(home), OMP_VERIFY_OMP_BIN: FAKE_OMP_BIN };

    const group = await spawnCli(["--config", "cfg.json", "doctor"], {
      cwd: repo,
      env,
    });
    assert.equal(group.code, 0, group.stdout + group.stderr);
    const groupBody = parseJsonObject(group.stdout);
    assert.equal(groupBody.ok, true);
    assert.equal(groupBody.command, "doctor");
    const groupData = groupBody.data as Record<string, unknown>;
    const groupChecks = groupData.checks as Array<Record<string, unknown>>;
    assert.ok(
      groupChecks.some((check) => check.name === "omp" && check.ok === true),
    );

    const unknownOption = await spawnCli(["cli", "run", "--bogus"], {
      cwd: repo,
      env,
    });
    assert.equal(unknownOption.code, 2, unknownOption.stdout + unknownOption.stderr);
    const unknownBody = parseJsonObject(unknownOption.stdout);
    assert.equal(unknownBody.ok, false);
    assert.equal(unknownBody.command, "cli run");

    const topOption = await spawnCli(["--bogus"], { cwd: repo, env });
    assert.equal(topOption.code, 2, topOption.stdout + topOption.stderr);
    assert.equal(parseJsonObject(topOption.stdout).command, "omp-verify");

    const groupOption = await spawnCli(["doctor", "--bogus"], { cwd: repo, env });
    assert.equal(groupOption.code, 2, groupOption.stdout + groupOption.stderr);
    assert.equal(parseJsonObject(groupOption.stdout).command, "doctor");
  });
});

test("Story 15: symlinked launcher runs version from another cwd", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const link = join(dir, "omp-verify-link");
    symlinkSync(BIN_PATH, link);
    const result = await spawnCli(["version"], {
      cwd: elsewhere,
      env: baseEnv(home),
      binPath: link,
    });
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.deepEqual(body, {
      ok: true,
      command: "version",
      data: { version: "0.1.0" },
    });
  });
});

test("Story 15: OMP_VERIFY_NODE selects the Node binary the launcher runs instead of PATH's node", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = makeTempGitRepo(join(dir, "repo"));
    const fakeBin = join(dir, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeNode = join(fakeBin, "node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 97\n");
    chmodSync(fakeNode, 0o755);
    const path = `${fakeBin}:${process.env.PATH ?? ""}`;

    const viaPath = await spawnCli(["version"], {
      cwd: repo,
      env: { ...baseEnv(home), PATH: path, OMP_VERIFY_NODE: undefined },
    });
    assert.equal(viaPath.code, 97, "without OMP_VERIFY_NODE the launcher runs PATH's first node");

    const viaOverride = await spawnCli(["version"], {
      cwd: repo,
      env: { ...baseEnv(home), PATH: path, OMP_VERIFY_NODE: process.execPath },
    });
    assert.equal(viaOverride.code, 0, viaOverride.stderr);
    assert.deepEqual(parseJsonObject(viaOverride.stdout), {
      ok: true,
      command: "version",
      data: { version: "0.1.0" },
    });
  });
});
