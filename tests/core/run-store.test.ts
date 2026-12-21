import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VerifyError } from "../../src/core/errors.ts";
import {
  createRun,
  updateJsonFile,
  updateRunState,
  type RunState,
} from "../../src/core/run-store.ts";
import { withTempDir } from "../helpers.ts";

const RUN_ID = "ov-20260101T000000-abcdef";
const TSX_LOADER = fileURLToPath(
  new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url),
);
const STATE_WRITER = fileURLToPath(
  new URL("../fixtures/state-writer.ts", import.meta.url),
);

function setupRoot(dir: string): string {
  const root = join(dir, "home");
  process.env.OMP_VERIFY_HOME = root;
  process.env.OMP_VERIFY_PROFILES_DIR = join(dir, "profiles");
  return root;
}

function spawnWriter(args: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>();
  const child = spawn(process.execPath, ["--import", TSX_LOADER, STATE_WRITER, ...args], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", reject);
  child.once("close", (code) => resolve({ code, stdout, stderr }));
  return promise;
}

test("Story 12 rule: two processes each append 200 entries through updateRunState and keep all 400", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);

    const [first, second] = await Promise.all([
      spawnWriter([root, RUN_ID, "1000", "200", "writer-a"]),
      spawnWriter([root, RUN_ID, "2000", "200", "writer-b"]),
    ]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);

    const state = JSON.parse(
      readFileSync(join(root, "runs", RUN_ID, "state.json"), "utf8"),
    ) as RunState;
    assert.equal(state.pids.length, 400, `lost updates: got ${state.pids.length}`);
    assert.equal(new Set(state.pids.map((entry) => entry.pid)).size, 400);
  });
});

test("Story 12 rule: a lock naming a dead pid is taken over", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof dead.pid, "number");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: dead.pid, at: new Date().toISOString() }),
    );

    const next = updateRunState(root, RUN_ID, (current) => ({
      ...current,
      profile: "/tmp/profile",
    }));

    assert.equal(next.profile, "/tmp/profile");
    assert.equal(existsSync(lockPath), false);
  });
});

test("Story 12 rule: an empty lock file older than 10 s is taken over", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(lockPath, "");
    const old = new Date(Date.now() - 11000);
    utimesSync(lockPath, old, old);

    const next = updateRunState(root, RUN_ID, (current) => ({
      ...current,
      profile: "/tmp/profile",
    }));

    assert.equal(next.profile, "/tmp/profile");
    assert.equal(existsSync(lockPath), false);
  });
});

test("Story 12 rule: a fresh takeover guard blocks a second taker and leaves both files", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    const guardPath = `${lockPath}.takeover`;
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(typeof dead.pid, "number");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: dead.pid, at: new Date().toISOString() }),
    );
    const lockBefore = readFileSync(lockPath, "utf8");
    writeFileSync(guardPath, "");

    assert.throws(
      () => updateJsonFile(statePath, (current) => current, { timeoutMs: 100 }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        return true;
      },
    );

    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, "utf8"), lockBefore);
    assert.equal(existsSync(guardPath), true);
  });
});

test("Story 12 rule: updateJsonFile with an identity mutate leaves bytes and mtime unchanged", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const beforeBytes = readFileSync(statePath, "utf8");
    const fixed = new Date(Date.now() - 5000);
    utimesSync(statePath, fixed, fixed);
    const beforeMtime = statSync(statePath).mtimeMs;

    const result = updateJsonFile(statePath, (current) => current);

    assert.deepEqual(result, JSON.parse(beforeBytes));
    assert.equal(readFileSync(statePath, "utf8"), beforeBytes);
    assert.equal(statSync(statePath).mtimeMs, beforeMtime);
  });
});

test("Story 12 rule: a lock with at older than 10 s is taken over", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        at: new Date(Date.now() - 11000).toISOString(),
      }),
    );

    const next = updateRunState(root, RUN_ID, (current) => ({
      ...current,
      profile: "/tmp/profile",
    }));

    assert.equal(next.profile, "/tmp/profile");
    assert.equal(existsSync(lockPath), false);
  });
});

test("Story 12 rule: a fresh lock held by a live process makes updateJsonFile throw precondition naming the lock path", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
    );
    try {
      assert.throws(
        () => updateJsonFile(statePath, (current) => current, { timeoutMs: 100 }),
        (error: unknown) => {
          assert.ok(error instanceof VerifyError);
          assert.equal(error.code, "precondition");
          assert.ok(
            error.message.includes(lockPath),
            `message must name ${lockPath}: ${error.message}`,
          );
          assert.ok(
            error.message.includes(String(process.pid)),
            `message must name holder pid ${process.pid}: ${error.message}`,
          );
          assert.equal(
            error.fix,
            `rerun the command; if no omp-verify process is running, remove ${lockPath}`,
          );
          return true;
        },
      );
      assert.equal(existsSync(lockPath), true);
    } finally {
      rmSync(lockPath, { force: true });
    }
  });
});

test("Story 12 rule: default lock timeout waits past a 2.5 s live lock hold", async (t) => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    const holdMs = 2500;
    const holderScript = [
      'const fs = require("node:fs");',
      `const lockPath = ${JSON.stringify(lockPath)};`,
      `const holdMs = ${holdMs};`,
      "fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);",
      "fs.rmSync(lockPath, { force: true });",
    ].join(" ");
    const holder = spawn(process.execPath, ["-e", holderScript], {
      env: process.env,
      stdio: "ignore",
      detached: true,
    });
    t.after(() => {
      if (holder.pid !== undefined) {
        try {
          process.kill(-holder.pid, "SIGKILL");
        } catch {
          // Holder already exited.
        }
      }
    });
    const poll = new Int32Array(new SharedArrayBuffer(4));
    const lockDeadline = Date.now() + 10000;
    while (!existsSync(lockPath) && Date.now() < lockDeadline) {
      Atomics.wait(poll, 0, 0, 10);
    }
    assert.equal(existsSync(lockPath), true, "holder process did not create lock");

    const next = updateJsonFile<RunState>(statePath, (current) => ({
      ...current,
      profile: "/tmp/profile",
    }));

    assert.equal(next.profile, "/tmp/profile");
    assert.equal(
      (JSON.parse(readFileSync(statePath, "utf8")) as RunState).profile,
      "/tmp/profile",
    );
    assert.equal(existsSync(lockPath), false);
  });
});

test("Story 12 rule: mutate throwing leaves no lock file and the original file unchanged", async () => {
  await withTempDir(async (dir) => {
    const root = setupRoot(dir);
    createRun(root, "cli", RUN_ID);
    const statePath = join(root, "runs", RUN_ID, "state.json");
    const lockPath = `${statePath}.lock`;
    const before = readFileSync(statePath, "utf8");

    assert.throws(
      () =>
        updateRunState(root, RUN_ID, () => {
          throw new Error("boom");
        }),
      /boom/,
    );

    assert.equal(existsSync(lockPath), false);
    assert.equal(readFileSync(statePath, "utf8"), before);
  });
});
