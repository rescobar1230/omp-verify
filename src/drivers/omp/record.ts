import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEvent, writeSummary } from "../../core/evidence.ts";
import { VerifyError } from "../../core/errors.ts";
import { summarizeOmpRun, type OmpEvent } from "../../core/omp-summary.ts";
import { isValidRunId, readRun, type RunState } from "../../core/run-store.ts";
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
  const path = join(evidenceDir, "events.jsonl");
  if (!existsSync(path)) {
    return [];
  }
  const text = readFileSync(path, "utf8");
  if (text.length === 0) {
    return [];
  }
  const lines = text.split("\n");
  lines.pop();
  const events: OmpEvent[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "type" in parsed &&
      typeof parsed.type === "string" &&
      "at" in parsed &&
      typeof parsed.at === "string"
    ) {
      events.push(parsed as OmpEvent);
    }
  }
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

export async function recordAssertion(
  root: string,
  state: RunState,
  assertion: { name: string; passed: boolean; detail?: string },
): Promise<void> {
  await recordEvent(root, state, {
    type: "assertion",
    name: assertion.name,
    passed: assertion.passed,
    ...(assertion.detail === undefined ? {} : { detail: assertion.detail }),
  });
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
