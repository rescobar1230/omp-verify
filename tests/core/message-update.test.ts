import assert from "node:assert/strict";
import { test } from "node:test";
import { reduceMessageUpdate } from "../../src/core/message-update.ts";

function update(): Record<string, unknown> {
  return {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "so far" }] },
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: " far",
      partial: { role: "assistant", content: [{ type: "text", text: "so far" }] },
    },
    extra: 1,
  };
}

const REDUCED = {
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " far" },
  extra: 1,
};

test("Story 10 rule: a top-level message_update loses the repeated message and keeps the rest", () => {
  const frame = update();
  assert.deepEqual(reduceMessageUpdate(frame), REDUCED);
  assert.deepEqual(frame, update(), "input must not be mutated");
});

test("Story 10 rule: a message_update inside a subagent_event loses the repeated message", () => {
  const wrap = (event: unknown): Record<string, unknown> => ({
    type: "subagent_event",
    payload: { id: "worker-1", index: 0, event },
  });
  const frame = wrap(update());
  assert.deepEqual(reduceMessageUpdate(frame), wrap(REDUCED));
  assert.deepEqual(frame, wrap(update()), "input must not be mutated");
});

test("Story 10 rule: an update with only one repeated field loses that field", () => {
  assert.deepEqual(reduceMessageUpdate({ type: "message_update", message: {} }), {
    type: "message_update",
  });
  assert.deepEqual(
    reduceMessageUpdate({ type: "message_update", assistantMessageEvent: { partial: {}, delta: "a" } }),
    { type: "message_update", assistantMessageEvent: { delta: "a" } },
  );
});

test("Story 10 rule: other frames and updates with neither field are returned as they are", () => {
  const frames: Record<string, unknown>[] = [
    { type: "message_update", payload: { text: "x" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } },
    { type: "message_end", message: { role: "assistant" } },
    { type: "subagent_event", payload: { id: "a", event: { type: "message_end", message: {} } } },
    { type: "subagent_event", payload: { id: "a", event: { type: "message_update" } } },
    { type: "subagent_event" },
  ];
  for (const frame of frames) {
    assert.equal(reduceMessageUpdate(frame), frame, JSON.stringify(frame));
  }
});
