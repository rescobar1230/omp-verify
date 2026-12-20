import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  buildPlan,
  executePlan,
  type CleanupPlan,
  type CleanupPorts,
} from "../../src/core/cleanup-plan.ts";
import { VerifyError } from "../../src/core/errors.ts";
import type { RunState } from "../../src/core/run-store.ts";
import { withTempDir } from "../helpers.ts";

function makeState(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: "ov-20260101T000000-abcdef",
    kind: "cli",
    createdAt: "2026-01-01T00:00:00.000Z",
    scratchDir: "/placeholder/scratch",
    evidenceDir: "/placeholder/evidence",
    pids: [],
    tmux: null,
    profile: null,
    ...overrides,
  };
}

function assertRefused(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof VerifyError);
    assert.equal(error.code, "precondition");
    assert.ok(error.message.includes(path), `message must name ${path}: ${error.message}`);
    return true;
  });
}

test("Rule: plan removes scratch under the run dir and never evidence", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const scratchDir = join(runDir, "scratch");
    const evidenceDir = join(runDir, "evidence");
    mkdirSync(scratchDir, { recursive: true });
    mkdirSync(evidenceDir, { recursive: true });
    const state = makeState({ runId: "r1", scratchDir, evidenceDir });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan, {
      kill: [],
      tmux: [],
      remove: [join(realpathSync(runDir), "scratch")],
    });
  });
});

test("Rule: plan carries recorded pids and tmux windows into kill and tmux", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const pids = [{ pid: 111, pgid: 111, role: "host" }];
    const tmux = { socket: "omp-verify-r1", window: "main" };
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      pids,
      tmux,
    });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan.kill, pids);
    assert.deepEqual(plan.tmux, [tmux]);
  });
});

test("Rule: scratch path outside the run dir is refused and names the path", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const outside = join(dir, "outside");
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const state = makeState({
      runId: "r1",
      scratchDir: outside,
      evidenceDir: join(runDir, "evidence"),
    });

    assertRefused(() => buildPlan(state, runDir, join(dir, "profiles")), outside);
  });
});

test("Rule: sibling directory sharing the run dir prefix is refused", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const sibling = `${runDir}-evil`;
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    mkdirSync(sibling, { recursive: true });
    const state = makeState({
      runId: "r1",
      scratchDir: sibling,
      evidenceDir: join(runDir, "evidence"),
    });

    assertRefused(() => buildPlan(state, runDir, join(dir, "profiles")), sibling);
  });
});

test("Rule: symlink inside the run dir pointing outside is refused", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const outside = join(dir, "outside");
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const link = join(runDir, "scratch");
    symlinkSync(outside, link);
    const state = makeState({
      runId: "r1",
      scratchDir: link,
      evidenceDir: join(runDir, "evidence"),
    });

    assertRefused(() => buildPlan(state, runDir, join(dir, "profiles")), link);
    assert.ok(existsSync(outside));
  });
});

test("Rule: the run dir itself, the evidence dir and paths under it are refused", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const evidenceDir = join(runDir, "evidence");
    mkdirSync(join(evidenceDir, "panes"), { recursive: true });
    const profilesDir = join(dir, "profiles");

    for (const candidate of [runDir, evidenceDir, join(evidenceDir, "panes")]) {
      const state = makeState({
        runId: "r1",
        scratchDir: candidate,
        evidenceDir,
      });
      assertRefused(() => buildPlan(state, runDir, profilesDir), candidate);
    }
  });
});

test("Rule: the profile is removed only when named omp-verify-<runId> in the profiles dir", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const profilesDir = join(dir, "profiles");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const allowed = join(profilesDir, "omp-verify-r1");
    const other = join(profilesDir, "omp-verify-other");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(other, { recursive: true });

    const allowedState = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      profile: allowed,
    });
    const allowedPlan = buildPlan(allowedState, runDir, profilesDir);
    assert.deepEqual(allowedPlan.remove, [
      join(realpathSync(runDir), "scratch"),
      join(realpathSync(profilesDir), "omp-verify-r1"),
    ]);

    const refusedState = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      profile: other,
    });
    assertRefused(() => buildPlan(refusedState, runDir, profilesDir), other);
  });
});

test("Rule: already-cleaned run returns an empty plan before any path check", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const state = makeState({
      runId: "r1",
      scratchDir: join(dir, "outside"),
      evidenceDir: join(runDir, "evidence"),
      cleanedAt: "2026-01-01T00:00:01.000Z",
    });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan, { kill: [], tmux: [], remove: [] });
  });
});

test("Rule: missing scratch dir does not throw and stays in the plan", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const evidenceDir = join(runDir, "evidence");
    mkdirSync(evidenceDir, { recursive: true });
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir,
    });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan.remove, [join(realpathSync(runDir), "scratch")]);
  });
});

test("Rule: executePlan runs every action and collects failures from any port", async () => {
  const plan: CleanupPlan = {
    kill: [{ pid: 111, pgid: 111, role: "host" }],
    tmux: [{ socket: "sock", window: "main" }],
    remove: ["/a", "/b"],
  };
  const calls: string[] = [];
  const ports: CleanupPorts = {
    kill(pgid, signal) {
      calls.push(`kill:${pgid}:${signal}`);
      throw new Error("kill denied");
    },
    isAlive(pid) {
      calls.push(`isAlive:${pid}`);
      return true;
    },
    killTmuxServer(socket) {
      calls.push(`tmux:${socket}`);
      throw new Error("tmux denied");
    },
    removeDir(path) {
      calls.push(`remove:${path}`);
      if (path === "/a") {
        throw new Error("boom");
      }
    },
  };

  const result = executePlan(plan, ports);

  assert.ok(calls.includes("kill:111:SIGTERM"));
  assert.ok(calls.includes("tmux:sock"));
  assert.ok(calls.includes("remove:/a"));
  assert.ok(calls.includes("remove:/b"));
  assert.deepEqual(result.failures, [
    { target: "pid:111", error: "kill denied" },
    { target: "tmux:sock", error: "tmux denied" },
    { target: "/a", error: "boom" },
  ]);
});

test("Rule: fixed evidence dir is protected even when state.evidenceDir points elsewhere", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    const fixedEvidence = join(runDir, "evidence");
    const elsewhere = join(dir, "elsewhere-evidence");
    mkdirSync(join(fixedEvidence, "panes"), { recursive: true });
    mkdirSync(elsewhere, { recursive: true });

    for (const candidate of [fixedEvidence, join(fixedEvidence, "panes")]) {
      const state = makeState({
        runId: "r1",
        scratchDir: candidate,
        evidenceDir: elsewhere,
      });
      assertRefused(() => buildPlan(state, runDir, join(dir, "profiles")), candidate);
    }
    assert.ok(existsSync(join(fixedEvidence, "panes")));
  });
});

test("Rule: runId with a path separator or dot-dot segment is refused for scratch and profile", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "victim");
    const profilesDir = join(dir, "profiles");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    const badId = "x/../../../victim";

    for (const profile of [null, join(profilesDir, `omp-verify-${badId}`)]) {
      const state = makeState({
        runId: badId,
        scratchDir: join(runDir, "scratch"),
        evidenceDir: join(runDir, "evidence"),
        profile,
      });
      assert.throws(
        () => buildPlan(state, runDir, profilesDir),
        (error: unknown) => {
          assert.ok(error instanceof VerifyError);
          assert.equal(error.code, "precondition");
          assert.ok(error.message.includes(badId), error.message);
          return true;
        },
      );
    }
  });
});
