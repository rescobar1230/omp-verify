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
  const exitCode =
    ompExit !== undefined && typeof ompExit.code === "number" ? ompExit.code : null;
  const cleanup = [...events].reverse().find((event) => event.type === "cleanup");
  const endedAt =
    ompExit !== undefined && typeof ompExit.at === "string"
      ? ompExit.at
      : cleanup !== undefined && typeof cleanup.at === "string"
        ? cleanup.at
        : null;
  return {
    runId: state.runId,
    driver: "omp",
    driverVersion,
    startedAt: state.createdAt,
    endedAt,
    commands: [],
    assertions,
    passed: exitCode === 0 && assertions.every((assertion) => assertion.passed),
    ompVersion: state.omp?.version ?? null,
    model: null,
    spendUsd: null,
  };
}
