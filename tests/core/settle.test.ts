import assert from "node:assert/strict";
import { test } from "node:test";
import {
  settleStep,
  type PromptResultFrame,
  type SettleState,
} from "../../src/drivers/omp/settle.ts";

const PROMPT_ID = "p1";

function promptResponse(): Record<string, unknown> {
  return {
    type: "response",
    id: PROMPT_ID,
    command: "prompt",
    success: true,
    data: null,
  };
}

function promptResult(id: string): Record<string, unknown> {
  return {
    type: "prompt_result",
    id,
    agentInvoked: true,
    status: "completed",
    sessionSettled: false,
  };
}

function awaitingResult(): SettleState {
  return settleStep({ phase: "awaiting_response" }, PROMPT_ID, promptResponse());
}

test("Story 3: settleStep ignores a session_settled before prompt_result", () => {
  const waiting = awaitingResult();
  assert.deepEqual(waiting, { phase: "awaiting_result" });

  const early = settleStep(waiting, PROMPT_ID, { type: "session_settled" });
  assert.deepEqual(early, { phase: "awaiting_result" });

  const afterResult = settleStep(early, PROMPT_ID, promptResult(PROMPT_ID));
  const expectedResult: PromptResultFrame = {
    type: "prompt_result",
    id: PROMPT_ID,
    agentInvoked: true,
    status: "completed",
    sessionSettled: false,
  };
  assert.deepEqual(afterResult, {
    phase: "awaiting_settled",
    result: expectedResult,
  });

  const done = settleStep(afterResult, PROMPT_ID, { type: "session_settled" });
  assert.deepEqual(done, {
    phase: "done",
    result: expectedResult,
    agentInvoked: true,
  });
});

test("Story 3: settleStep ignores a prompt_result for another id", () => {
  const waiting = awaitingResult();
  assert.deepEqual(waiting, { phase: "awaiting_result" });

  const ignored = settleStep(waiting, PROMPT_ID, promptResult("other"));
  assert.deepEqual(ignored, { phase: "awaiting_result" });
});
