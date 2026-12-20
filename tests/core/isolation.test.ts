import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ompArgs,
  ompEnv,
  profileName,
} from "../../src/drivers/omp/isolation.ts";

test("Story 1: profileName and ompArgs build the isolated RPC command line", () => {
  assert.equal(profileName("ov-20260101T000000-abcdef"), "omp-verify-ov-20260101T000000-abcdef");
  assert.deepEqual(
    ompArgs({
      runId: "ov-1",
      scratchDir: "/runs/ov-1/scratch",
      extensions: [],
      maxCostUsd: 0.5,
      maxTimeSec: 600,
      lane: "rpc",
    }),
    [
      "--mode",
      "rpc",
      "--no-ui",
      "--profile",
      "omp-verify-ov-1",
      "--no-extensions",
      "--cwd",
      "/runs/ov-1/scratch",
      "--max-cost",
      "0.5",
      "--max-time",
      "600",
    ],
  );
  assert.deepEqual(
    ompArgs({
      runId: "ov-2",
      scratchDir: "/runs/ov-2/scratch",
      extensions: ["/ext/a.ts", "/ext/b.ts"],
      maxCostUsd: 1.25,
      maxTimeSec: 120,
      lane: "rpc",
    }),
    [
      "--mode",
      "rpc",
      "--no-ui",
      "--profile",
      "omp-verify-ov-2",
      "--no-extensions",
      "-e",
      "/ext/a.ts",
      "-e",
      "/ext/b.ts",
      "--cwd",
      "/runs/ov-2/scratch",
      "--max-cost",
      "1.25",
      "--max-time",
      "120",
    ],
  );
});

test("Story 8: ompArgs for the tmux lane omits RPC flags and passes model and thinking", () => {
  assert.deepEqual(
    ompArgs({
      runId: "ov-tmux",
      scratchDir: "/runs/ov-tmux/scratch",
      extensions: ["/ext/a.ts"],
      maxCostUsd: 0.5,
      maxTimeSec: 600,
      lane: "tmux",
      model: "haiku",
      thinking: "high",
    }),
    [
      "--profile",
      "omp-verify-ov-tmux",
      "--no-extensions",
      "-e",
      "/ext/a.ts",
      "--cwd",
      "/runs/ov-tmux/scratch",
      "--max-cost",
      "0.5",
      "--max-time",
      "600",
      "--model",
      "haiku",
      "--thinking",
      "high",
    ],
  );
});

test("Story 1: ompEnv overrides OMP_PROFILE and strips PI_PROFILE and PI_CODING_AGENT_DIR", () => {
  const source: NodeJS.ProcessEnv = {
    OMP_PROFILE: "default",
    PI_PROFILE: "legacy",
    PI_CODING_AGENT_DIR: "/pi/agent",
    PATH: "/usr/bin",
    KEEP_ME: "kept",
  };
  const env = ompEnv(source, "ov-1");
  assert.equal(env.OMP_PROFILE, "omp-verify-ov-1");
  assert.equal("PI_PROFILE" in env, false);
  assert.equal("PI_CODING_AGENT_DIR" in env, false);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.KEEP_ME, "kept");
  assert.equal(source.OMP_PROFILE, "default");
  assert.equal(source.PI_PROFILE, "legacy");
  assert.equal(source.PI_CODING_AGENT_DIR, "/pi/agent");
});
