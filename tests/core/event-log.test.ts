import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OmpEvent } from "../../src/core/omp-summary.ts";
import { forEachEvent } from "../../src/drivers/omp/event-log.ts";
import { readEvents } from "../../src/drivers/omp/record.ts";

const AT = "2026-01-01T00:00:00.000Z";

function logWith(text: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "omp-verify-event-log-"));
  const path = join(dir, "events.jsonl");
  writeFileSync(path, text);
  return { dir, path };
}

function line(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ at: AT, ...fields })}\n`;
}

function read(path: string, chunkBytes?: number): OmpEvent[] {
  const events: OmpEvent[] = [];
  forEachEvent(path, (event) => events.push(event), chunkBytes);
  return events;
}

test("Story 1 rule: a multi-byte character split across a chunk boundary survives", () => {
  const text = "é€😀".repeat(4);
  const { path } = logWith(line({ type: "a", text }) + line({ type: "b", text }));
  for (let chunkBytes = 1; chunkBytes <= 9; chunkBytes += 1) {
    assert.deepEqual(read(path, chunkBytes), [
      { at: AT, type: "a", text },
      { at: AT, type: "b", text },
    ]);
  }
});

test("Story 1 rule: a line longer than one chunk is read whole, and so are the lines after it", () => {
  const long = "x".repeat(500);
  const longer = "y".repeat(2000);
  const { path } = logWith(
    line({ type: "a", text: long }) +
      line({ type: "b" }) +
      line({ type: "c", text: longer }) +
      line({ type: "d" }),
  );
  assert.deepEqual(read(path, 16), [
    { at: AT, type: "a", text: long },
    { at: AT, type: "b" },
    { at: AT, type: "c", text: longer },
    { at: AT, type: "d" },
  ]);
});

test("Story 1 rule: a last line without a newline is ignored, even when it parses", () => {
  const { path } = logWith(`${line({ type: "a" })}${JSON.stringify({ at: AT, type: "torn" })}`);
  assert.deepEqual(read(path, 8), [{ at: AT, type: "a" }]);
});

test("Story 1 rule: lines that are not events are skipped", () => {
  const { path } = logWith(
    [
      "",
      "not json",
      "null",
      "[1]",
      '"text"',
      `{"at":"${AT}"}`,
      '{"type":"no-at"}',
      `{"type":1,"at":"${AT}"}`,
      "",
    ].join("\n") + line({ type: "a" }),
  );
  assert.deepEqual(read(path), [{ at: AT, type: "a" }]);
});

test("Story 1 rule: an empty file and a missing file give no events", () => {
  const { dir, path } = logWith("");
  assert.deepEqual(read(path), []);
  assert.deepEqual(read(join(dir, "absent.jsonl")), []);
  assert.deepEqual(readEvents(join(dir, "absent")), []);
});

test("Story 1 rule: an evidence directory that is a regular file gives no events", () => {
  const { path } = logWith("");
  assert.deepEqual(readEvents(path), []);
});

test("Story 10: readEvents shrinks message_update frames of an earlier log and marks nothing", () => {
  const stored = {
    type: "message_update",
    message: { text: "so far" },
    assistantMessageEvent: { delta: "far", partial: { text: "so far" } },
  };
  const { dir } = logWith(
    line({ type: "rpc_out", seq: 1, frame: stored }) +
      line({ type: "other", seq: 2, frame: stored }),
  );
  assert.deepEqual(readEvents(dir), [
    {
      at: AT,
      type: "rpc_out",
      seq: 1,
      frame: { type: "message_update", assistantMessageEvent: { delta: "far" } },
    },
    { at: AT, type: "other", seq: 2, frame: stored },
  ]);
});
