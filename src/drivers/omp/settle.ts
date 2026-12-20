export type SettleState =
  | { phase: "awaiting_response" }
  | { phase: "awaiting_result" }
  | { phase: "awaiting_settled"; result: PromptResultFrame }
  | { phase: "done"; result: PromptResultFrame | null; agentInvoked: boolean }
  | { phase: "failed"; reason: "response_error" | "omp_exit"; detail: string };

export interface PromptResultFrame {
  type: "prompt_result";
  id: string;
  agentInvoked: boolean;
  status: string;
  sessionSettled: boolean;
  error?: { message: string; code?: string; retryable: boolean };
}

function ompExitFailure(frame: Record<string, unknown>): SettleState | null {
  if (frame.type !== "omp_exit") {
    return null;
  }
  const code = typeof frame.code === "number" ? String(frame.code) : "null";
  const signal = typeof frame.signal === "string" ? ` (signal ${frame.signal})` : "";
  return {
    phase: "failed",
    reason: "omp_exit",
    detail: `omp exited with code ${code}${signal}`,
  };
}

export function toPromptResultFrame(
  frame: Record<string, unknown>,
  promptId: string,
): PromptResultFrame {
  const result: PromptResultFrame = {
    type: "prompt_result",
    id: typeof frame.id === "string" ? frame.id : promptId,
    agentInvoked: frame.agentInvoked === true,
    status: typeof frame.status === "string" ? frame.status : "",
    sessionSettled: frame.sessionSettled === true,
  };
  const error = frame.error;
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    const message =
      "message" in error && typeof error.message === "string" ? error.message : "";
    const retryable =
      "retryable" in error && typeof error.retryable === "boolean"
        ? error.retryable
        : false;
    const code =
      "code" in error && typeof error.code === "string" ? error.code : undefined;
    result.error = {
      message,
      retryable,
      ...(code === undefined ? {} : { code }),
    };
  }
  return result;
}

function responseAgentInvoked(frame: Record<string, unknown>): boolean {
  const data = frame.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return true;
  }
  return !("agentInvoked" in data && data.agentInvoked === false);
}

export function settleStep(
  state: SettleState,
  promptId: string,
  frame: Record<string, unknown>,
): SettleState {
  switch (state.phase) {
    case "awaiting_response": {
      const exit = ompExitFailure(frame);
      if (exit !== null) {
        return exit;
      }
      if (frame.type !== "response" || frame.id !== promptId) {
        return state;
      }
      if (frame.success !== true) {
        const detail =
          typeof frame.error === "string" && frame.error.length > 0
            ? frame.error
            : "prompt command failed";
        return { phase: "failed", reason: "response_error", detail };
      }
      if (!responseAgentInvoked(frame)) {
        return { phase: "done", result: null, agentInvoked: false };
      }
      return { phase: "awaiting_result" };
    }
    case "awaiting_result": {
      const exit = ompExitFailure(frame);
      if (exit !== null) {
        return exit;
      }
      if (frame.type !== "prompt_result" || frame.id !== promptId) {
        return state;
      }
      return {
        phase: "awaiting_settled",
        result: toPromptResultFrame(frame, promptId),
      };
    }
    case "awaiting_settled": {
      const exit = ompExitFailure(frame);
      if (exit !== null) {
        return exit;
      }
      if (frame.type !== "session_settled") {
        return state;
      }
      return {
        phase: "done",
        result: state.result,
        agentInvoked: state.result.agentInvoked,
      };
    }
    case "done":
    case "failed":
      return state;
    default: {
      const neverCheck: never = state;
      return neverCheck;
    }
  }
}
