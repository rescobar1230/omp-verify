import { VerifyError } from "./errors.ts";
import type { EvidenceTruncated, OmpEvent } from "./omp-summary.ts";
import { nameCut, type ExpectationResult } from "./tool-calls.ts";

export interface LifecycleEntry {
  status: string;
  at: string;
  seq: number;
}

export interface SubagentRecord {
  id: string;
  agent: string | null;
  index: number | null;
  parentToolCallId: string | null;
  detached: boolean | null;
  sessionFile: string | null;
  status: string;
  lifecycle: LifecycleEntry[];
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface SpawnSite {
  at: string;
  seq: number;
}

export function collectSubagents(events: OmpEvent[]): {
  subagents: SubagentRecord[];
  progressFrames: Record<string, number>;
} {
  const taskStarts = new Map<string, SpawnSite>();
  for (const event of events) {
    if (
      event.type !== "rpc_out" ||
      typeof event.seq !== "number"
    ) {
      continue;
    }
    const frame = asObject(event.frame);
    if (frame === null || frame.type !== "tool_execution_start") {
      continue;
    }
    const source = asObject(frame.payload) ?? frame;
    const toolCallId =
      typeof source.toolCallId === "string"
        ? source.toolCallId
        : typeof frame.toolCallId === "string"
          ? frame.toolCallId
          : null;
    const toolName =
      typeof source.toolName === "string"
        ? source.toolName
        : typeof frame.toolName === "string"
          ? frame.toolName
          : null;
    if (toolCallId === null || toolName !== "task") {
      continue;
    }
    if (!taskStarts.has(toolCallId)) {
      taskStarts.set(toolCallId, { at: event.at, seq: event.seq });
    }
  }

  const records = new Map<string, SubagentRecord>();
  const progressFrames: Record<string, number> = {};
  for (const event of events) {
    if (event.type !== "rpc_out") {
      continue;
    }
    const frame = asObject(event.frame);
    if (frame === null) {
      continue;
    }
    if (frame.type === "subagent_progress") {
      const payload = asObject(frame.payload);
      const id =
        typeof payload?.id === "string"
          ? payload.id
          : typeof frame.id === "string"
            ? frame.id
            : null;
      if (id !== null) {
        progressFrames[id] = (progressFrames[id] ?? 0) + 1;
      }
      continue;
    }
    if (frame.type !== "subagent_lifecycle") {
      continue;
    }
    const payload = asObject(frame.payload);
    if (
      payload === null ||
      typeof payload.id !== "string" ||
      typeof payload.status !== "string"
    ) {
      continue;
    }
    if (typeof event.seq !== "number") {
      continue;
    }
    let record = records.get(payload.id);
    if (record === undefined) {
      record = {
        id: payload.id,
        agent: null,
        index: null,
        parentToolCallId: null,
        detached: null,
        sessionFile: null,
        status: payload.status,
        lifecycle: [],
      };
      records.set(payload.id, record);
    }
    if (typeof payload.agent === "string") {
      record.agent = payload.agent;
    }
    if (typeof payload.index === "number") {
      record.index = payload.index;
    }
    if (typeof payload.parentToolCallId === "string") {
      record.parentToolCallId = payload.parentToolCallId;
    }
    if (typeof payload.detached === "boolean") {
      record.detached = payload.detached;
    }
    if (typeof payload.sessionFile === "string") {
      record.sessionFile = payload.sessionFile;
    }
    record.status = payload.status;
    record.lifecycle.push({
      status: payload.status,
      at: event.at,
      seq: event.seq,
    });
  }

  const subagents = [...records.values()].map((record) => {
    const first = record.lifecycle[0];
    const spawnSite =
      (record.parentToolCallId === null
        ? undefined
        : taskStarts.get(record.parentToolCallId)) ??
      (first === undefined ? undefined : { at: first.at, seq: first.seq });
    const lifecycle =
      spawnSite === undefined
        ? [...record.lifecycle]
        : [
            { status: "spawned", at: spawnSite.at, seq: spawnSite.seq },
            ...record.lifecycle,
          ];
    return {
      ...record,
      status: record.lifecycle[record.lifecycle.length - 1]?.status ?? record.status,
      lifecycle,
    };
  });

  subagents.sort((left, right) => {
    if (left.index !== right.index) {
      if (left.index === null) {
        return 1;
      }
      if (right.index === null) {
        return -1;
      }
      return left.index - right.index;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return { subagents, progressFrames };
}

export type SubagentExpectation =
  | { kind: "status"; target: string; status: string }
  | { kind: "order"; steps: { target: string; status: string }[] }
  | { kind: "none_running" };

export function parseSubagentExpectation(
  flag: "--expect" | "--expect-order" | "--expect-none-running",
  value: string | true,
): SubagentExpectation {
  if (flag === "--expect-none-running") {
    if (value === true) {
      return { kind: "none_running" };
    }
    throw new VerifyError(
      "usage",
      `Invalid --expect-none-running value "${value}": expected no value`,
      "omp-verify omp subagents --help",
    );
  }
  const shown = typeof value === "string" ? value : String(value);
  if (flag === "--expect") {
    const format = "<id-or-agent>=<status>";
    if (typeof value !== "string") {
      throw new VerifyError(
        "usage",
        `Invalid --expect value "${shown}": expected ${format}`,
        "omp-verify omp subagents --help",
      );
    }
    const equalsIndex = value.indexOf("=");
    const target = equalsIndex === -1 ? "" : value.slice(0, equalsIndex);
    const status = equalsIndex === -1 ? "" : value.slice(equalsIndex + 1);
    if (target.length === 0 || status.length === 0) {
      throw new VerifyError(
        "usage",
        `Invalid --expect value "${shown}": expected ${format}`,
        "omp-verify omp subagents --help",
      );
    }
    return { kind: "status", target, status };
  }
  const format = "<a>:<status>,<b>:<status>[,…]";
  if (typeof value !== "string") {
    throw new VerifyError(
      "usage",
      `Invalid --expect-order value "${shown}": expected ${format}`,
      "omp-verify omp subagents --help",
    );
  }
  const pairs = value.split(",");
  if (pairs.length < 2) {
    throw new VerifyError(
      "usage",
      `Invalid --expect-order value "${shown}": expected ${format}`,
      "omp-verify omp subagents --help",
    );
  }
  const steps: { target: string; status: string }[] = [];
  for (const pair of pairs) {
    const colonIndex = pair.indexOf(":");
    const target = colonIndex === -1 ? "" : pair.slice(0, colonIndex);
    const status = colonIndex === -1 ? "" : pair.slice(colonIndex + 1);
    if (target.length === 0 || status.length === 0) {
      throw new VerifyError(
        "usage",
        `Invalid --expect-order value "${shown}": expected ${format}`,
        "omp-verify omp subagents --help",
      );
    }
    steps.push({ target, status });
  }
  return { kind: "order", steps };
}

function describeLifecycle(subagent: SubagentRecord): string {
  const steps = subagent.lifecycle
    .map((entry) => `${entry.status}@${entry.seq}`)
    .join(" → ");
  return `${subagent.id}(${subagent.agent ?? "null"}): ${steps}`;
}

function matchSubagents(
  subagents: SubagentRecord[],
  target: string,
): SubagentRecord[] {
  const byId = subagents.filter((subagent) => subagent.id === target);
  if (byId.length > 0) {
    return byId;
  }
  return subagents.filter((subagent) => subagent.agent === target);
}

function targetDetail(
  matched: SubagentRecord[],
  target: string,
  stored: string,
): string {
  if (matched.length === 0) {
    return `no ${stored}subagent matches "${target}"`;
  }
  return matched.map(describeLifecycle).join("; ");
}

function firstSeqForStatus(
  matched: SubagentRecord[],
  status: string,
): number | null {
  let first: number | null = null;
  for (const subagent of matched) {
    for (const entry of subagent.lifecycle) {
      if (entry.status === status && (first === null || entry.seq < first)) {
        first = entry.seq;
      }
    }
  }
  return first;
}

export function checkSubagentExpectations(
  subagents: SubagentRecord[],
  exps: SubagentExpectation[],
  truncated: EvidenceTruncated | null = null,
): ExpectationResult[] {
  return exps.map((expectation) =>
    nameCut(checkSubagentExpectation(subagents, expectation, truncated), truncated),
  );
}

function checkSubagentExpectation(
  subagents: SubagentRecord[],
  expectation: SubagentExpectation,
  truncated: EvidenceTruncated | null,
): ExpectationResult {
  // A dropped event may have held the missing evidence, so speak only of what is stored.
  const stored = truncated === null ? "" : "stored ";
  if (expectation.kind === "status") {
    const matched = matchSubagents(subagents, expectation.target);
    const passed = matched.some((subagent) =>
      subagent.lifecycle.some((entry) => entry.status === expectation.status),
    );
    return {
      name: `subagents: ${expectation.target}=${expectation.status}`,
      passed,
      detail: targetDetail(matched, expectation.target, stored),
    };
  }
  if (expectation.kind === "none_running") {
    const running = subagents.filter((subagent) => subagent.status === "started");
    if (running.length === 0) {
      // A dropped event may have started a subagent, so absence proves nothing.
      return {
        name: "subagents: none running",
        passed: truncated === null,
        detail: `no ${stored}subagent is running`,
      };
    }
    return {
      name: "subagents: none running",
      passed: false,
      detail: running.map(describeLifecycle).join("; "),
    };
  }
  const details: string[] = [];
  const seqs: Array<number | null> = [];
  for (const step of expectation.steps) {
    const matched = matchSubagents(subagents, step.target);
    details.push(targetDetail(matched, step.target, stored));
    seqs.push(firstSeqForStatus(matched, step.status));
  }
  let passed = seqs.every((seq) => seq !== null);
  if (passed) {
    for (let index = 1; index < seqs.length; index += 1) {
      if ((seqs[index] as number) <= (seqs[index - 1] as number)) {
        passed = false;
        break;
      }
    }
  }
  return {
    name: `subagents: order ${expectation.steps
      .map((step) => `${step.target}:${step.status}`)
      .join(",")}`,
    passed,
    detail: details.join("; "),
  };
}
