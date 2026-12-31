import { asRecord } from "./tool-calls.ts";

type Frame = Record<string, unknown>;

function reduceUpdate(update: Frame): Frame {
  if (update.type !== "message_update") {
    return update;
  }
  const inner = asRecord(update.assistantMessageEvent);
  const hasPartial = inner !== null && "partial" in inner;
  if (!("message" in update) && !hasPartial) {
    return update;
  }
  const { message: _message, ...reduced } = update;
  if (hasPartial) {
    const { partial: _partial, ...rest } = inner;
    reduced.assistantMessageEvent = rest;
  }
  return reduced;
}

/**
 * Drops the copies of the whole message so far that a `message_update` repeats,
 * at the top level or inside a `subagent_event`. Does not change its input, and
 * returns the same object when there is nothing to remove.
 */
export function reduceMessageUpdate(frame: Frame): Frame {
  if (frame.type !== "subagent_event") {
    return reduceUpdate(frame);
  }
  const payload = asRecord(frame.payload);
  const inner = asRecord(payload?.event);
  if (payload === null || inner === null) {
    return frame;
  }
  const event = reduceUpdate(inner);
  return event === inner ? frame : { ...frame, payload: { ...payload, event } };
}
