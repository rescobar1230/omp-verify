import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  scratchDir: string;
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

async function createRun(caller: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  const result = await spawnCli(["cli", "run", "--", "sh", "-c", "echo hi"], {
    cwd: caller,
    env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const data = parseJsonObject(result.stdout).data as unknown as {
    runId: string;
    runDir: string;
    evidenceDir: string;
  };
  return { ...data, scratchDir: join(data.runDir, "scratch") };
}

function readState(runDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<string, unknown>;
}

function writeState(runDir: string, state: Record<string, unknown>): void {
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state, null, 2));
}

function errorOf(stdout: string): { code: string; message: string; fix: string; context?: Record<string, unknown> } {
  const body = parseJsonObject(stdout);
  assert.equal(body.ok, false, stdout);
  return body.error as unknown as {
    code: string;
    message: string;
    fix: string;
    context?: Record<string, unknown>;
  };
}

test("Story 13: cleanup --dry-run prints the plan naming scratch and removes nothing", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);

    const result = await spawnCli(
      ["cleanup", "--run", run.runId, "--dry-run"],
      { cwd: caller, env },
    );

    assert.equal(result.code, 0, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.command, "cleanup");
    const data = body.data as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(data).sort(), ["done", "evidenceDir", "plan", "runId"]);
    assert.equal(data.runId, run.runId);
    assert.equal(data.done, false);
    assert.equal(data.evidenceDir, run.evidenceDir);
    assert.deepEqual(data.plan, {
      kill: [],
      tmux: [],
      remove: [realpathSync(run.scratchDir)],
    });
    assert.ok(existsSync(run.scratchDir), "scratch must still exist after dry-run");
    assert.equal(readState(run.runDir).cleanedAt, undefined);
  });
});

test("Story 11: cleanup removes scratch, keeps evidence and marks cleanedAt", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    writeFileSync(join(run.scratchDir, "work.txt"), "scratch\n");
    const summaryBefore = readFileSync(join(run.evidenceDir, "summary.json"), "utf8");
    const eventsBefore = readFileSync(join(run.evidenceDir, "events.jsonl"), "utf8");

    const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 0, result.stdout + result.stderr);
    const data = parseJsonObject(result.stdout).data as unknown as Record<string, unknown>;
    assert.equal(data.runId, run.runId);
    assert.equal(data.done, true);
    assert.equal(data.evidenceDir, run.evidenceDir);
    assert.deepEqual(data.plan, {
      kill: [],
      tmux: [],
      remove: [realpathSync(run.runDir) + "/scratch"],
    });
    assert.ok(!existsSync(run.scratchDir), "scratch must be removed");
    assert.equal(typeof readState(run.runDir).cleanedAt, "string");
    assert.ok(existsSync(join(run.evidenceDir, "events.jsonl")));
    assert.ok(existsSync(join(run.evidenceDir, "summary.json")));
    assert.equal(readFileSync(join(run.evidenceDir, "events.jsonl"), "utf8"), eventsBefore);
    assert.equal(readFileSync(join(run.evidenceDir, "summary.json"), "utf8"), summaryBefore);

    const evidence = await spawnCli(["evidence", "--run", run.runId], { cwd: caller, env });
    assert.equal(evidence.code, 0, evidence.stdout + evidence.stderr);
    const evidenceData = parseJsonObject(evidence.stdout).data as unknown as {
      summary: Record<string, unknown>;
      files: string[];
    };
    assert.equal(evidenceData.summary.runId, run.runId);
    assert.equal(evidenceData.summary.passed, true);
    assert.ok(evidenceData.files.includes("summary.json"));
    assert.ok(evidenceData.files.includes("events.jsonl"));
  });
});

test("Story 11: cleanup on an already-cleaned run is a no-op success with an empty plan", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    const first = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const cleanedAt = readState(run.runDir).cleanedAt;
    assert.equal(typeof cleanedAt, "string");

    const second = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(second.code, 0, second.stdout + second.stderr);
    const data = parseJsonObject(second.stdout).data as unknown as Record<string, unknown>;
    assert.equal(data.done, true);
    assert.deepEqual(data.plan, { kill: [], tmux: [], remove: [] });
    assert.equal(data.evidenceDir, run.evidenceDir);
    assert.equal(readState(run.runDir).cleanedAt, cleanedAt);
  });
});

test("Story 12: cleanup refuses a scratch path outside the run dir naming it and removes nothing", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    const outside = join(dir, "outside");
    mkdirSync(outside);
    const state = readState(run.runDir);
    writeState(run.runDir, { ...state, scratchDir: outside });

    const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout + result.stderr);
    const error = errorOf(result.stdout);
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes(outside), error.message);
    assert.ok(existsSync(outside), "outside directory must still exist");
    assert.ok(existsSync(run.scratchDir), "real scratch must still exist");
    assert.ok(existsSync(join(run.evidenceDir, "summary.json")));
    assert.equal(readState(run.runDir).cleanedAt, undefined);
  });
});

test("Story 12: one refused recorded path removes nothing", async () => {
  await withTempDir(async (dir) => {
    const { caller, env, profiles } = await setup(dir);
    const run = await createRun(caller, env);
    const otherProfile = join(profiles, "omp-verify-other");
    mkdirSync(otherProfile, { recursive: true });
    const state = readState(run.runDir);
    writeState(run.runDir, { ...state, profile: otherProfile });

    const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout + result.stderr);
    const error = errorOf(result.stdout);
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes(otherProfile), error.message);
    assert.ok(existsSync(run.scratchDir), "scratch must not be removed on refusal");
    assert.ok(existsSync(otherProfile), "refused profile must not be removed");
  });
});

test("Story 14: cleanup without --run exits 2 usage naming evidence --list", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);

    const result = await spawnCli(["cleanup"], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout);
    const error = errorOf(result.stdout);
    assert.equal(error.code, "usage");
    assert.match(error.fix, /omp-verify evidence --list/);
  });
});

test("Story 12: cleanup permission failure exits 1 check_failed naming the path while later actions still run", async () => {
  await withTempDir(async (dir) => {
    const { caller, env, profiles } = await setup(dir);
    const run = await createRun(caller, env);
    const blocked = join(run.scratchDir, "blocked");
    mkdirSync(blocked);
    writeFileSync(join(blocked, "child.txt"), "locked\n");
    const profileDir = join(profiles, `omp-verify-${run.runId}`);
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "auth.txt"), "profile\n");
    const state = readState(run.runDir);
    writeState(run.runDir, { ...state, profile: profileDir });
    chmodSync(blocked, 0o500);

    try {
      const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

      assert.equal(result.code, 1, result.stdout + result.stderr);
      const error = errorOf(result.stdout);
      assert.equal(error.code, "check_failed");
      assert.ok(
        error.message.includes(realpathSync(run.scratchDir)),
        `message must name scratch: ${error.message}`,
      );
      const context = error.context as unknown as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(context).sort(),
        ["done", "evidenceDir", "failures", "plan", "runId"],
      );
      assert.equal(context.runId, run.runId);
      assert.equal(context.done, true);
      assert.equal(context.evidenceDir, run.evidenceDir);
      const failures = context.failures as unknown as { target: string; error: string }[];
      assert.ok(failures.length >= 1);
      assert.ok(failures[0]?.target.includes(run.scratchDir));
      assert.ok(!existsSync(profileDir), "recorded profile directory must still be removed");
      assert.equal(readState(run.runDir).cleanedAt, undefined);
      assert.ok(existsSync(join(run.evidenceDir, "summary.json")));
    } finally {
      chmodSync(blocked, 0o700);
      rmSync(blocked, { recursive: true, force: true });
    }
  });
});

test("Story 11: cleanup refuses tampered state whose scratch points at the fixed evidence dir", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    const fakeEvidence = join(dir, "elsewhere-evidence");
    const fixedEvidence = join(run.runDir, "evidence");
    const state = readState(run.runDir);
    writeState(run.runDir, { ...state, evidenceDir: fakeEvidence, scratchDir: fixedEvidence });

    const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout + result.stderr);
    const error = errorOf(result.stdout);
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes(fixedEvidence), error.message);
    assert.ok(existsSync(join(fixedEvidence, "events.jsonl")), "events must survive");
    assert.ok(existsSync(join(fixedEvidence, "summary.json")), "summary must survive");
    assert.equal(readState(run.runDir).cleanedAt, undefined);
  });
});

test("Story 12: cleanup rejects a run id that is not a single path segment", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);

    for (const badId of ["", ".", "..", "../x", "a/b", "a\\b"]) {
      const result = await spawnCli(["cleanup", "--run", badId], { cwd: caller, env });
      assert.equal(result.code, 2, `${JSON.stringify(badId)}: ${result.stdout}`);
      const error = errorOf(result.stdout);
      assert.equal(error.code, "usage");
      assert.match(error.fix, /omp-verify evidence --list/);
    }
  });
});

test("Story 12: cleanup refuses state.json whose runId differs from the requested id", async () => {
  await withTempDir(async (dir) => {
    const { caller, env } = await setup(dir);
    const run = await createRun(caller, env);
    const state = readState(run.runDir);
    writeState(run.runDir, { ...state, runId: "ov-tampered" });

    const result = await spawnCli(["cleanup", "--run", run.runId], { cwd: caller, env });

    assert.equal(result.code, 2, result.stdout + result.stderr);
    const error = errorOf(result.stdout);
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes("ov-tampered"), error.message);
    assert.ok(existsSync(run.scratchDir), "scratch must still exist");
    assert.ok(existsSync(join(run.evidenceDir, "summary.json")));
    assert.equal(readState(run.runDir).cleanedAt, undefined);
  });
});
