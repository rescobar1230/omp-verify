import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEvent, writeSummary } from "../../core/evidence.ts";
import { VerifyError } from "../../core/errors.ts";
import { reduceMessageUpdate } from "../../core/message-update.ts";
import {
  findTruncation,
  summarizeOmpRun,
  type OmpEvent,
} from "../../core/omp-summary.ts";
import { isValidRunId, readRun, type RunState } from "../../core/run-store.ts";
import { asRecord, nameCut, type ExpectationResult } from "../../core/tool-calls.ts";
import { forEachEvent } from "./event-log.ts";
import { hostRequest } from "./host-client.ts";

function driverVersion(): string {
  const pkgPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
  const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "version" in parsed &&
    typeof parsed.version === "string"
  ) {
    return parsed.version;
  }
  throw new Error(`package.json at ${pkgPath} has no version string`);
}

export function readEvents(evidenceDir: string): OmpEvent[] {
  const events: OmpEvent[] = [];
  forEachEvent(join(evidenceDir, "events.jsonl"), (event) => {
    const frame = event.type === "rpc_out" ? asRecord(event.frame) : null;
    if (frame !== null) {
      // The event was just parsed for this call, so it is safe to change in place.
      event.frame = reduceMessageUpdate(frame);
    }
    events.push(event);
  });
  return events;
}

export function appendAndRebuild(
  state: RunState,
  event: { type: string } & Record<string, unknown>,
): number {
  const events = readEvents(state.evidenceDir);
  const maxSeq = events.reduce(
    (max, entry) => (typeof entry.seq === "number" && entry.seq > max ? entry.seq : max),
    0,
  );
  const full = { ...event, at: new Date().toISOString(), seq: maxSeq + 1 };
  appendEvent(state.evidenceDir, full);
  writeSummary(
    state.evidenceDir,
    summarizeOmpRun(state, [...events, full], driverVersion()),
  );
  return full.seq;
}

export async function recordEvent(
  root: string,
  state: RunState,
  event: { type: string } & Record<string, unknown>,
): Promise<number> {
  const socket = state.omp?.socket ?? null;
  if (socket !== null) {
    const response = await hostRequest(socket, { op: "record", event });
    if (response.ok) {
      const data = response.data;
      if (
        typeof data === "object" &&
        data !== null &&
        !Array.isArray(data) &&
        "seq" in data &&
        typeof data.seq === "number"
      ) {
        return data.seq;
      }
      throw new VerifyError(
        "precondition",
        "Run host record response has no numeric seq",
        `omp-verify evidence --run ${state.runId}`,
      );
    }
  }
  return appendAndRebuild(state, event);
}

interface Assertion {
  name: string;
  passed: boolean;
  detail?: string;
}

export async function recordAssertion(
  root: string,
  state: RunState,
  assertion: Assertion,
): Promise<void> {
  await recordEvent(root, state, {
    type: "assertion",
    name: assertion.name,
    passed: assertion.passed,
    ...(assertion.detail === undefined ? {} : { detail: assertion.detail }),
  });
}

/**
 * Decides from `events` and records the assertions. If the log was cut after
 * `events` was read, decides once more from the new log and records the
 * assertions that changed. A failed assertion stays failed, because it is
 * already recorded and so the run's summary has failed: the command must not
 * report a pass. `decide` must return the assertions in the same order each time.
 */
export async function recordDecision<D extends { assertions: ExpectationResult[] }>(
  root: string,
  state: RunState,
  events: OmpEvent[],
  decide: (events: OmpEvent[]) => D,
): Promise<D> {
  const first = decide(events);
  for (const assertion of first.assertions) {
    await recordAssertion(root, state, assertion);
  }
  // The marker is written at most once, so one repeat is enough.
  if (first.assertions.length === 0 || findTruncation(events) !== null) {
    return first;
  }
  const later = readEvents(state.evidenceDir);
  const truncation = findTruncation(later);
  if (truncation === null) {
    return first;
  }
  const second = decide(later);
  const assertions: ExpectationResult[] = [];
  for (const [index, assertion] of second.assertions.entries()) {
    const before = first.assertions[index]!;
    const kept =
      assertion.passed && !before.passed
        ? nameCut({ ...before, detail: `${before.detail} when first checked` }, truncation)
        : assertion;
    if (before.passed !== kept.passed || before.detail !== kept.detail) {
      await recordAssertion(root, state, kept);
    }
    assertions.push(kept);
  }
  return { ...second, assertions };
}

export function loadOmpRun(
  root: string,
  runId: unknown,
  lanes: ("rpc" | "tmux")[],
): RunState {
  if (typeof runId !== "string" || !isValidRunId(runId)) {
    const shown = typeof runId === "string" ? runId : String(runId);
    throw new VerifyError(
      "usage",
      `Invalid run id: ${shown}`,
      "omp-verify evidence --list",
    );
  }
  const state = readRun(root, runId);
  if (state.kind !== "omp") {
    throw new VerifyError(
      "usage",
      `Run ${runId} has kind "${state.kind}", not "omp"`,
      "omp-verify evidence --list",
    );
  }
  const lane = state.omp?.lane;
  if (lane === undefined || !lanes.includes(lane)) {
    const fix =
      lane === "tmux"
        ? `omp-verify omp screen --run ${runId}`
        : lane === "rpc" && lanes.includes("tmux") && !lanes.includes("rpc")
          ? `omp-verify omp prompt --run ${runId}`
          : "omp-verify evidence --list";
    throw new VerifyError(
      "usage",
      `Run ${runId} has omp lane ${lane === undefined ? "unknown" : `"${lane}"`}, expected ${lanes.join(" or ")}`,
      fix,
    );
  }
  return state;
}
