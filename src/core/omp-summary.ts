import type { Summary } from "./evidence.ts";
import type { RunState } from "./run-store.ts";

export interface OmpEvent {
  type: string;
  at: string;
  seq?: number;
  [key: string]: unknown;
}

export function summarizeOmpRun(
  state: RunState,
  events: OmpEvent[],
  driverVersion: string,
): Summary {
  const ompExit = [...events].reverse().find((event) => event.type === "omp_exit");
  const assertions = events
    .filter((event) => event.type === "assertion")
    .map((event) => {
      const assertion: { name: string; passed: boolean; detail?: string } = {
        name: typeof event.name === "string" ? event.name : "",
        passed: event.passed === true,
      };
      if (typeof event.detail === "string") {
        assertion.detail = event.detail;
      }
      return assertion;
    });
  const timedOutPromptIds = new Set(
    events
      .filter((event) => event.type === "prompt_timeout" && typeof event.promptId === "string")
      .map((event) => event.promptId as string),
  );
  const commands = events
    .filter((event) => event.type === "command")
    .map((event) => {
      const command =
        typeof event.command === "string"
          ? event.command
          : Array.isArray(event.command)
            ? event.command.map((part) => String(part))
            : String(event.command ?? "");
      const exitCode =
        typeof event.exitCode === "number"
          ? event.exitCode
          : event.status === "completed"
            ? 0
            : 1;
      const timedOut =
        event.timedOut === true ||
        (typeof event.promptId === "string" && timedOutPromptIds.has(event.promptId));
      return {
        command,
        exitCode,
        timedOut,
      };
    });
  const exitCode =
    ompExit !== undefined && typeof ompExit.code === "number" ? ompExit.code : null;
  const cleanup = [...events].reverse().find((event) => event.type === "cleanup");
  const endedAt =
    ompExit !== undefined && typeof ompExit.at === "string"
      ? ompExit.at
      : cleanup !== undefined && typeof cleanup.at === "string"
        ? cleanup.at
        : null;
  const modelSelected = [...events]
    .reverse()
    .find((event) => event.type === "model_selected");
  const model =
    modelSelected !== undefined &&
    typeof modelSelected.provider === "string" &&
    typeof modelSelected.id === "string"
      ? `${modelSelected.provider}/${modelSelected.id}`
      : null;
  return {
    runId: state.runId,
    driver: "omp",
    driverVersion,
    startedAt: state.createdAt,
    endedAt,
    commands,
    assertions,
    passed: exitCode === 0 && assertions.every((assertion) => assertion.passed),
    ompVersion: state.omp?.version ?? null,
    model,
    spendUsd: null,
  };
}
