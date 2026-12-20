import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunState } from "../../src/core/run-store.ts";
import { recordEvent } from "../../src/drivers/omp/record.ts";
import { withTempDir } from "../helpers.ts";

test("Story 6 rule: recordEvent returns the seq of the appended event on the no-socket fallback path", async () => {
  await withTempDir(async (dir) => {
    const evidenceDir = join(dir, "evidence");
    mkdirSync(evidenceDir, { recursive: true });
    const state: RunState = {
      runId: "ov-1",
      kind: "omp",
      createdAt: "2026-01-01T00:00:00.000Z",
      scratchDir: join(dir, "scratch"),
      evidenceDir,
      pids: [],
      tmux: null,
      profile: null,
      omp: {
        lane: "rpc",
        bin: "/fake/omp",
        version: "19.4.0",
        args: [],
        profileName: "omp-verify-ov-1",
        socket: null,
        extensions: [],
      },
    };
    const seq = await recordEvent(join(dir, "home"), state, {
      type: "state_snapshot",
      data: { x: 1 },
    });
    const events = readFileSync(join(evidenceDir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(typeof seq, "number");
    assert.equal(seq, events[events.length - 1]?.seq);
    assert.equal(events[events.length - 1]?.type, "state_snapshot");
  });
});
