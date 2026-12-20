import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForStableScreen } from "../../src/drivers/tmux/screen-settle.ts";

function scriptedCapture(sequence: string[]): () => string {
  let index = 0;
  return () => {
    const value = sequence[Math.min(index, sequence.length - 1)] ?? "";
    index += 1;
    return value;
  };
}

function fakeClock(start: number): { now(): number; sleep(ms: number): Promise<void> } {
  let current = start;
  return {
    now() {
      return current;
    },
    sleep(ms: number) {
      current += ms;
      return Promise.resolve();
    },
  };
}

test("Story 8 rule: waitForStableScreen settles on two equal consecutive captures", async () => {
  const clock = fakeClock(0);
  const result = await waitForStableScreen(
    scriptedCapture(["a", "b", "b"]),
    { settleMs: 100, timeoutMs: 1000 },
    clock,
  );
  assert.deepEqual(result, { settled: true, text: "b", captures: 3, elapsedMs: 200 });
});

test("Story 8 rule: waitForStableScreen times out with the last capture when the screen keeps changing", async () => {
  const clock = fakeClock(0);
  const result = await waitForStableScreen(
    scriptedCapture(["a", "b", "c", "d", "e"]),
    { settleMs: 100, timeoutMs: 200 },
    clock,
  );
  assert.deepEqual(result, { settled: false, text: "c", captures: 3, elapsedMs: 200 });
});

test("Story 8 rule: waitForStableScreen keeps capturing until equal captures satisfy until", async () => {
  const clock = fakeClock(0);
  const result = await waitForStableScreen(
    scriptedCapture(["x", "x", "y", "y"]),
    {
      settleMs: 100,
      timeoutMs: 1000,
      until: (text) => text.includes("y"),
    },
    clock,
  );
  assert.deepEqual(result, { settled: true, text: "y", captures: 4, elapsedMs: 300 });
});

test("Story 8 rule: waitForStableScreen measures its deadline from the first capture", async () => {
  const clock = fakeClock(1_000_000);
  const result = await waitForStableScreen(
    scriptedCapture(["a", "b", "b"]),
    { settleMs: 300, timeoutMs: 600 },
    clock,
  );
  assert.deepEqual(result, { settled: true, text: "b", captures: 3, elapsedMs: 600 });
});

test("Story 8 rule: a long settle interval cannot extend the deadline", async () => {
  const clock = fakeClock(0);
  const result = await waitForStableScreen(
    scriptedCapture(["a", "b", "c", "d"]),
    { settleMs: 60_000, timeoutMs: 1000 },
    clock,
  );
  assert.equal(result.settled, false);
  assert.equal(result.text, "b");
  assert.ok(result.elapsedMs <= 1000, `elapsed ${result.elapsedMs}ms exceeded the 1000ms deadline`);
});

test("Story 8 rule: equal captures closer than settleMs do not settle", async () => {
  const clock = fakeClock(0);
  const result = await waitForStableScreen(
    scriptedCapture(["x", "x", "x"]),
    { settleMs: 600, timeoutMs: 500 },
    clock,
  );
  assert.deepEqual(result, { settled: false, text: "x", captures: 2, elapsedMs: 500 });
});
