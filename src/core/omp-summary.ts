import type { Summary } from "./evidence.ts";
import type { RunState } from "./run-store.ts";

export interface OmpEvent {
  type: string;
  at: string;
  seq?: number;
  [key: string]: unknown;
}

export interface EvidenceTruncated {
  seq: number;
  maxLogBytes: number;
}

export function findTruncation(events: OmpEvent[]): EvidenceTruncated | null {
  const marker = events.find((event) => event.type === "evidence_truncated");
  return marker !== undefined &&
    typeof marker.seq === "number" &&
    typeof marker.maxLogBytes === "number"
    ? { seq: marker.seq, maxLogBytes: marker.maxLogBytes }
    : null;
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
  const seenCaps = new Set<string>();
  for (const event of events) {
    if (event.type !== "cap_hit") {
      continue;
    }
    if (event.cap !== "cost" && event.cap !== "time") {
      continue;
    }
    if (seenCaps.has(event.cap)) {
      continue;
    }
    seenCaps.add(event.cap);
    assertions.push({ name: `cap: ${event.cap}`, passed: false });
  }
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
  const spendEvents = events.filter((event) => event.type === "spend");
  const lastSpend = spendEvents[spendEvents.length - 1];
  const truncation = findTruncation(events);
  const spendUsd =
    lastSpend !== undefined &&
    typeof lastSpend.spendUsd === "number" &&
    Number.isFinite(lastSpend.spendUsd)
      ? lastSpend.spendUsd
      : null;
  return {
    runId: state.runId,
    driver: "omp",
    driverVersion,
    startedAt: state.createdAt,
    endedAt,
    commands,
    assertions,
    passed:
      state.omp?.lane === "tmux"
        ? assertions.every((assertion) => assertion.passed)
        : exitCode === 0 && assertions.every((assertion) => assertion.passed),
    ompVersion: state.omp?.version ?? null,
    model,
    spendUsd,
    ...(truncation === null ? {} : { evidenceTruncated: truncation }),
  };
}
