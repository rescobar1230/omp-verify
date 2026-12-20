import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseJsonObject,
  spawnCli,
  withTempDir,
} from "../helpers.ts";

interface RunResult {
  runId: string;
  runDir: string;
  evidenceDir: string;
}

async function setup(
  dir: string,
): Promise<{ home: string; profiles: string; caller: string; env: NodeJS.ProcessEnv }> {
  const home = join(dir, "home");
  const profiles = join(dir, "profiles");
  const caller = join(dir, "caller");
  mkdirSync(caller, { recursive: true });
  const env = { OMP_VERIFY_HOME: home, OMP_VERIFY_PROFILES_DIR: profiles };
  return { home, profiles, caller, env };
}

async function createRun(
  caller: string,
  env: NodeJS.ProcessEnv,
): Promise<RunResult> {
  const result = await spawnCli(["cli", "run", "--", "sh", "-c", "echo hi"], {
    cwd: caller,
    env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  return body.data as unknown as RunResult;
}

function editState(runDir: string, patch: Record<string, unknown>): void {
  const statePath = join(runDir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
  writeFileSync(statePath, JSON.stringify({ ...state, ...patch }, null, 2));
}

test("Story 11: evidence --run prints runId, evidenceDir, recursive sorted files and summary", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    mkdirSync(join(run.evidenceDir, "panes"), { recursive: true });
    writeFileSync(join(run.evidenceDir, "panes", "a.txt"), "pane\n");
    const summary = JSON.parse(
      readFileSync(join(run.evidenceDir, "summary.json"), "utf8"),
    ) as Record<string, unknown>;

    const result = await spawnCli(["evidence", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "evidence");
    const data = body.data as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(data).sort(), ["cleaned", "evidenceDir", "files", "runId", "summary"]);
    assert.equal(data.runId, run.runId);
    assert.equal(data.evidenceDir, run.evidenceDir);
    assert.deepEqual(data.files, ["events.jsonl", "panes/a.txt", "summary.json"]);
    assert.deepEqual(data.summary, summary);
  });
});

test("Story 11: evidence --run reports summary null when summary.json is missing", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    rmSync(join(run.evidenceDir, "summary.json"));

    const result = await spawnCli(["evidence", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as unknown as Record<string, unknown>;
    assert.equal(data.summary, null);
    assert.deepEqual(data.files, ["events.jsonl"]);
  });
});

test("Story 11: evidence --list lists runs newest first with passed and cleaned", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const older = await createRun(caller, env);
    const middle = await createRun(caller, env);
    const newer = await createRun(caller, env);
    editState(older.runDir, { createdAt: "2026-01-01T00:00:00.000Z" });
    editState(middle.runDir, { createdAt: "2026-01-02T00:00:00.000Z" });
    editState(newer.runDir, { createdAt: "2026-01-03T00:00:00.000Z" });
    rmSync(join(middle.evidenceDir, "summary.json"));
    editState(newer.runDir, { cleanedAt: "2026-01-04T00:00:00.000Z" });

    const result = await spawnCli(["evidence", "--list"], { cwd: caller, env });

    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.command, "evidence");
    const data = body.data as unknown as { runs: Record<string, unknown>[] };
    assert.deepEqual(data.runs, [
      {
        runId: newer.runId,
        kind: "cli",
        createdAt: "2026-01-03T00:00:00.000Z",
        passed: true,
        cleaned: true,
      },
      {
        runId: middle.runId,
        kind: "cli",
        createdAt: "2026-01-02T00:00:00.000Z",
        passed: null,
        cleaned: false,
      },
      {
        runId: older.runId,
        kind: "cli",
        createdAt: "2026-01-01T00:00:00.000Z",
        passed: true,
        cleaned: false,
      },
    ]);
  });
});

test("Story 14: evidence --run with an unknown run id exits 2 precondition naming evidence --list", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);

    const result = await spawnCli(["evidence", "--run", "ov-nope"], { cwd: caller, env });

    assert.equal(result.code, 2);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as unknown as { code: string; message: string; fix: string };
    assert.equal(error.code, "precondition");
    assert.match(error.message, /ov-nope/);
    assert.match(error.fix, /omp-verify evidence --list/);
  });
});

test("Story 14: evidence without exactly one of --run or --list exits 2 usage naming evidence --list", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);

    for (const args of [["evidence"], ["evidence", "--run", "x", "--list"]]) {
      const result = await spawnCli(args, { cwd: caller, env });
      assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      const error = body.error as unknown as { code: string; fix: string };
      assert.equal(error.code, "usage");
      assert.match(error.fix, /omp-verify evidence --list/);
    }
  });
});

test("Story 15: top-level and command help list evidence and cleanup with options and dry-run wording", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);

    const top = await spawnCli(["--help"], { cwd: caller, env });
    assert.equal(top.code, 0, top.stderr);
    const topData = parseJsonObject(top.stdout).data as unknown as {
      subcommands: { name: string; summary: string }[];
    };
    const evidenceEntry = topData.subcommands.find((entry) => entry.name === "evidence");
    const cleanupEntry = topData.subcommands.find((entry) => entry.name === "cleanup");
    assert.ok(evidenceEntry, "top-level help lists evidence");
    assert.ok(cleanupEntry, "top-level help lists cleanup");
    assert.equal(
      cleanupEntry.summary,
      "Remove a run's scratch and recorded processes; keep its evidence",
    );

    const evidenceHelp = await spawnCli(["evidence", "--help"], { cwd: caller, env });
    assert.equal(evidenceHelp.code, 0, evidenceHelp.stderr);
    const evidenceData = parseJsonObject(evidenceHelp.stdout).data as unknown as {
      options: { name: string; type: string; description: string }[];
      examples: string[];
    };
    const evidenceOptions = new Map(
      evidenceData.options.map((option) => [option.name, option]),
    );
    assert.equal(evidenceOptions.get("--run")?.type, "string");
    assert.equal(evidenceOptions.get("--list")?.type, "boolean");
    assert.ok(evidenceData.examples.length > 0);

    const cleanupHelp = await spawnCli(["cleanup", "--help"], { cwd: caller, env });
    assert.equal(cleanupHelp.code, 0, cleanupHelp.stderr);
    const cleanupData = parseJsonObject(cleanupHelp.stdout).data as unknown as {
      options: { name: string; type: string; description: string }[];
      examples: string[];
    };
    const cleanupOptions = new Map(
      cleanupData.options.map((option) => [option.name, option]),
    );
    assert.equal(cleanupOptions.get("--run")?.type, "string");
    const dryRun = cleanupOptions.get("--dry-run");
    assert.equal(dryRun?.type, "boolean");
    assert.match(dryRun?.description ?? "", /plan only/);
    assert.match(dryRun?.description ?? "", /removes nothing/);
    assert.ok(cleanupData.examples.length > 0);
  });
});

test("Story 14: evidence --run rejects a non-segment run id before reading outside runs", async () => {
  await withTempDir(async (dir) => {
    const { home, caller, env } = await setup(dir);
    const outside = join(home, "x");
    mkdirSync(join(outside, "evidence"), { recursive: true });
    writeFileSync(
      join(outside, "evidence", "summary.json"),
      JSON.stringify({ runId: "../x", passed: true }),
    );
    writeFileSync(
      join(outside, "state.json"),
      JSON.stringify({
        runId: "../x",
        kind: "cli",
        createdAt: "2026-01-01T00:00:00.000Z",
        scratchDir: join(outside, "scratch"),
        evidenceDir: join(outside, "evidence"),
        pids: [],
        tmux: null,
        profile: null,
      }),
    );

    for (const badId of ["", ".", "..", "../x", "a/b", "a\\b"]) {
      const result = await spawnCli(["evidence", "--run", badId], { cwd: caller, env });
      assert.equal(result.code, 2, `${JSON.stringify(badId)}: ${result.stdout}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      const error = body.error as unknown as { code: string; message: string; fix: string };
      assert.equal(error.code, "precondition");
      assert.equal(error.fix, "omp-verify evidence --list");
    }
  });
});

test("Story 11: evidence --run refuses state.json whose runId differs from the requested id", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    editState(run.runDir, { runId: "ov-tampered" });

    const result = await spawnCli(["evidence", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as unknown as { code: string; message: string; fix: string };
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes("ov-tampered"), error.message);
    assert.equal(error.fix, "omp-verify evidence --list");
  });
});
