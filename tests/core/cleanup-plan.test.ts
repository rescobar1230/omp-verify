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
    const host = { pid: 111, pgid: 111, role: "host", startTime: "100" };
    const omp = { pid: 222, pgid: 222, role: "omp", startTime: "200" };
    const tmux = { socket: "omp-verify-r1", window: "main" };
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      pids: [omp, host],
      tmux,
    });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan.kill, [host, omp]);
    assert.deepEqual(plan.tmux, [tmux]);
  });
});

test("Rule: plan refuses a recorded pid without startTime naming the pid", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      pids: [{ pid: 4242, pgid: 4242, role: "omp" }],
    });

    assert.throws(
      () => buildPlan(state, runDir, join(dir, "profiles")),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes("4242"), error.message);
        assert.equal(
          error.fix,
          "edit the run's state.json or stop the process manually",
        );
        return true;
      },
    );
  });
});

test("Rule: plan refuses a pid whose pgid is neither its own nor the recorded host group", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      pids: [
        { pid: 111, pgid: 111, role: "host", startTime: "100" },
        { pid: 222, pgid: 333, role: "omp", startTime: "200" },
      ],
    });

    assertRefused(() => buildPlan(state, runDir, join(dir, "profiles")), "222");
  });
});

test("Rule: plan signals a group shared with the host once under the host entry", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const host = { pid: 111, pgid: 111, role: "host", startTime: "100" };
    const omp = { pid: 222, pgid: 111, role: "omp", startTime: "200" };
    const state = makeState({
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
      pids: [omp, host],
    });

    const plan = buildPlan(state, runDir, join(dir, "profiles"));

    assert.deepEqual(plan.kill, [host]);
  });
});

test("Rule: plan refuses a tmux socket other than omp-verify-<runId> naming the socket", async () => {
  await withTempDir(async (dir) => {
    const runDir = join(dir, "runs", "r1");
    mkdirSync(join(runDir, "scratch"), { recursive: true });
    mkdirSync(join(runDir, "evidence"), { recursive: true });
    const base = {
      runId: "r1",
      scratchDir: join(runDir, "scratch"),
      evidenceDir: join(runDir, "evidence"),
    };
    const refusedState = makeState({
      ...base,
      tmux: { socket: "default", window: "main" },
    });
    assertRefused(() => buildPlan(refusedState, runDir, join(dir, "profiles")), "default");

    const ownSocket = { socket: "omp-verify-r1", window: "main" };
    const allowedState = makeState({ ...base, tmux: ownSocket });
    const plan = buildPlan(allowedState, runDir, join(dir, "profiles"));
    assert.deepEqual(plan.tmux, [ownSocket]);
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
    kill: [{ pid: 111, pgid: 111, role: "host", startTime: "100" }],
    tmux: [{ socket: "omp-verify-r1", window: "main" }],
    remove: ["/a", "/b"],
  };
  const calls: string[] = [];
  const ports: CleanupPorts = {
    identity(pid) {
      calls.push(`identity:${pid}`);
      return { alive: true, startTime: "100" };
    },
    signalGroup(pgid, signal) {
      calls.push(`signal:${pgid}:${signal}`);
      throw new Error("kill denied");
    },
    groupAlive(pgid) {
      calls.push(`groupAlive:${pgid}`);
      return false;
    },
    async sleep(ms) {
      calls.push(`sleep:${ms}`);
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

  const result = await executePlan(plan, ports);

  assert.ok(calls.includes("signal:111:SIGTERM"));
  assert.ok(calls.includes("tmux:omp-verify-r1"));
  assert.ok(calls.includes("remove:/a"));
  assert.ok(calls.includes("remove:/b"));
  assert.deepEqual(result.failures, [
    { target: "pid:111", error: "kill denied" },
    { target: "tmux:omp-verify-r1", error: "tmux denied" },
    { target: "/a", error: "boom" },
  ]);
});

test("Rule: executePlan sends SIGTERM, waits for the group, then SIGKILLs only a still-alive group", async () => {
  const plan: CleanupPlan = {
    kill: [
      { pid: 111, pgid: 111, role: "host", startTime: "100" },
      { pid: 222, pgid: 222, role: "omp", startTime: "200" },
    ],
    tmux: [],
    remove: [],
  };
  const alive = new Set([111, 222]);
  const calls: string[] = [];
  const ports: CleanupPorts = {
    identity(pid) {
      calls.push(`identity:${pid}`);
      return { alive: true, startTime: pid === 111 ? "100" : "200" };
    },
    signalGroup(pgid, signal) {
      calls.push(`signal:${pgid}:${signal}`);
      if (pgid === 111 && signal === "SIGTERM") {
        alive.delete(111);
      }
      if (pgid === 222 && signal === "SIGKILL") {
        alive.delete(222);
      }
    },
    groupAlive(pgid) {
      calls.push(`groupAlive:${pgid}`);
      return alive.has(pgid);
    },
    async sleep(ms) {
      calls.push(`sleep:${ms}`);
    },
    killTmuxServer() {
      return "killed";
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports, { termWaitMs: 300, killWaitMs: 100 });

  assert.deepEqual(
    calls.filter((call) => call.startsWith("signal:")),
    ["signal:111:SIGTERM", "signal:222:SIGTERM", "signal:222:SIGKILL"],
  );
  assert.equal(calls.includes("signal:111:SIGKILL"), false);
  assert.equal(calls.filter((call) => call === "identity:222").length, 2);
  const termIndex = calls.indexOf("signal:222:SIGTERM");
  const killIndex = calls.indexOf("signal:222:SIGKILL");
  const waitedMs = calls
    .slice(termIndex, killIndex)
    .filter((call) => call.startsWith("sleep:"))
    .reduce((sum, call) => sum + Number(call.slice("sleep:".length)), 0);
  assert.equal(waitedMs, 300);
  assert.deepEqual(result.stopped, [
    { pid: 111, role: "host", signal: "SIGTERM" },
    { pid: 222, role: "omp", signal: "SIGKILL" },
  ]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.failures, []);
});

test("Rule: executePlan skips gone and reused pids without signalling them", async () => {
  const plan: CleanupPlan = {
    kill: [
      { pid: 111, pgid: 111, role: "host", startTime: "100" },
      { pid: 222, pgid: 222, role: "omp", startTime: "200" },
      { pid: 333, pgid: 333, role: "omp", startTime: "300" },
    ],
    tmux: [],
    remove: [],
  };
  const signalled: string[] = [];
  const ports: CleanupPorts = {
    identity(pid) {
      if (pid === 111) {
        return { alive: false };
      }
      if (pid === 222) {
        return { alive: true, startTime: "999" };
      }
      return { alive: true, startTime: "300" };
    },
    signalGroup(pgid, signal) {
      signalled.push(`${pgid}:${signal}`);
    },
    groupAlive() {
      return false;
    },
    async sleep() {},
    killTmuxServer() {
      return "killed";
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports);

  assert.deepEqual(signalled, ["333:SIGTERM"]);
  assert.deepEqual(result.stopped, [{ pid: 333, role: "omp", signal: "SIGTERM" }]);
  assert.deepEqual(result.skipped, [
    { pid: 111, role: "host", reason: "gone" },
    { pid: 222, role: "omp", reason: "reused" },
  ]);
  assert.deepEqual(result.failures, []);
});

test("Rule: executePlan SIGKILLs a still-alive group after SIGTERM when the leader is gone", async () => {
  const plan: CleanupPlan = {
    kill: [{ pid: 222, pgid: 222, role: "omp", startTime: "200" }],
    tmux: [],
    remove: [],
  };
  let identityCalls = 0;
  const signalled: string[] = [];
  const ports: CleanupPorts = {
    identity() {
      identityCalls += 1;
      return identityCalls === 1 ? { alive: true, startTime: "200" } : { alive: false };
    },
    signalGroup(pgid, signal) {
      signalled.push(`${pgid}:${signal}`);
    },
    groupAlive() {
      return true;
    },
    async sleep() {},
    killTmuxServer() {
      return "killed";
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports, { termWaitMs: 100, killWaitMs: 100 });

  assert.deepEqual(signalled, ["222:SIGTERM", "222:SIGKILL"]);
  assert.deepEqual(result.stopped, [{ pid: 222, role: "omp", signal: "SIGKILL" }]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.failures, [
    { target: "pid:222", error: "still alive after SIGKILL" },
  ]);
});

test("Rule: executePlan skips a leader reused after SIGTERM without SIGKILL or a stopped entry", async () => {
  const plan: CleanupPlan = {
    kill: [{ pid: 222, pgid: 222, role: "omp", startTime: "200" }],
    tmux: [],
    remove: [],
  };
  let identityCalls = 0;
  const signalled: string[] = [];
  const ports: CleanupPorts = {
    identity() {
      identityCalls += 1;
      return identityCalls === 1
        ? { alive: true, startTime: "200" }
        : { alive: true, startTime: "999" };
    },
    signalGroup(pgid, signal) {
      signalled.push(`${pgid}:${signal}`);
    },
    groupAlive() {
      return true;
    },
    async sleep() {},
    killTmuxServer() {
      return "killed";
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports, { termWaitMs: 100, killWaitMs: 100 });

  assert.deepEqual(signalled, ["222:SIGTERM"]);
  assert.deepEqual(result.stopped, []);
  assert.deepEqual(result.skipped, [{ pid: 222, role: "omp", reason: "reused" }]);
  assert.deepEqual(result.failures, []);
});

test("Rule: executePlan reports a group still alive after SIGKILL as a pid failure", async () => {
  const plan: CleanupPlan = {
    kill: [{ pid: 222, pgid: 222, role: "omp", startTime: "200" }],
    tmux: [],
    remove: [],
  };
  const ports: CleanupPorts = {
    identity() {
      return { alive: true, startTime: "200" };
    },
    signalGroup() {},
    groupAlive() {
      return true;
    },
    async sleep() {},
    killTmuxServer() {
      return "killed";
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports, { termWaitMs: 100, killWaitMs: 100 });

  assert.deepEqual(result.stopped, [{ pid: 222, role: "omp", signal: "SIGKILL" }]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.failures, [
    { target: "pid:222", error: "still alive after SIGKILL" },
  ]);
});

test("Rule: executePlan reports tmux no_server as skipped gone and a throw as a tmux failure", async () => {
  const plan: CleanupPlan = {
    kill: [],
    tmux: [
      { socket: "omp-verify-r1", window: "main" },
      { socket: "omp-verify-r2", window: "main" },
    ],
    remove: [],
  };
  const ports: CleanupPorts = {
    identity() {
      return { alive: false };
    },
    signalGroup() {},
    groupAlive() {
      return false;
    },
    async sleep() {},
    killTmuxServer(socket) {
      if (socket === "omp-verify-r1") {
        return "no_server";
      }
      throw new Error("tmux denied");
    },
    removeDir() {},
  };

  const result = await executePlan(plan, ports);

  assert.deepEqual(result.stopped, []);
  assert.deepEqual(result.skipped, [
    { pid: null, socket: "omp-verify-r1", role: "tmux", reason: "gone" },
  ]);
  assert.deepEqual(result.failures, [
    { target: "tmux:omp-verify-r2", error: "tmux denied" },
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
