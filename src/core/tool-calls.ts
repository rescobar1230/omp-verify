import { isDeepStrictEqual } from "node:util";
import type { EvidenceTruncated, OmpEvent } from "./omp-summary.ts";

export interface ToolCall {
  toolCallId: string;
  name: string;
  input: unknown;
  result: unknown;
  isError: boolean | null;
  startedAt: string | null;
  endedAt: string | null;
  seq: number;
  promptId: string | null;
  subagentId: string | null;
  complete: boolean;
  via?: "bash";
}

interface ToolFrame {
  subagentId: string | null;
  frame: Record<string, unknown>;
}

interface PromptMark {
  seq: number;
  id: string;
}

interface CallEntry {
  toolCallId: string;
  name: string;
  input: unknown;
  result: unknown;
  isError: boolean | null;
  startedAt: string | null;
  endedAt: string | null;
  startSeq: number | null;
  endSeq: number | null;
  subagentId: string | null;
  complete: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// UNCERTAIN: the live probe ran at `progress`; with the `events` subscription a
// nested tool frame is assumed wrapped as
// {type:"subagent_event", payload:{id, event:{type:"tool_execution_start", …}}}.
// Seam B records the real shape; a mismatch is a fix inside this function only.
function toolFrameFromEvent(event: OmpEvent): ToolFrame | null {
  if (event.type !== "rpc_out") {
    return null;
  }
  const frame = asRecord(event.frame);
  if (frame === null) {
    return null;
  }
  if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
    return { subagentId: null, frame };
  }
  if (frame.type === "subagent_event") {
    const payload = asRecord(frame.payload);
    if (payload === null || typeof payload.id !== "string") {
      return null;
    }
    const inner = asRecord(payload.event);
    if (
      inner === null ||
      (inner.type !== "tool_execution_start" && inner.type !== "tool_execution_end")
    ) {
      return null;
    }
    return { subagentId: payload.id, frame: inner };
  }
  return null;
}

function promptMarks(events: OmpEvent[]): PromptMark[] {
  const marks: PromptMark[] = [];
  for (const event of events) {
    if (event.type !== "rpc_in" || typeof event.seq !== "number") {
      continue;
    }
    const command = asRecord(event.command);
    if (
      command === null ||
      command.type !== "prompt" ||
      typeof command.id !== "string"
    ) {
      continue;
    }
    marks.push({ seq: event.seq, id: command.id });
  }
  return marks.sort((left, right) => left.seq - right.seq);
}

function promptIdBefore(marks: PromptMark[], seq: number): string | null {
  let promptId: string | null = null;
  for (const mark of marks) {
    if (mark.seq >= seq) {
      break;
    }
    promptId = mark.id;
  }
  return promptId;
}

function bashToolCommandCalls(call: ToolCall): ToolCall[] {
  const result = asRecord(call.result);
  const details = result === null ? null : asRecord(result.details);
  const toolCommands = details === null ? undefined : details.toolCommands;
  if (!Array.isArray(toolCommands)) {
    return [];
  }
  const calls: ToolCall[] = [];
  toolCommands.forEach((raw, index) => {
    const entry = asRecord(raw);
    if (
      entry === null ||
      entry.mode !== "execute" ||
      typeof entry.tool !== "string"
    ) {
      return;
    }
    calls.push({
      toolCallId: `${call.toolCallId}#${index}`,
      name: entry.tool,
      input: entry.args ?? null,
      result: null,
      isError:
        typeof entry.exitCode === "number"
          ? entry.exitCode !== 0
          : call.isError,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      seq: call.seq,
      promptId: call.promptId,
      subagentId: call.subagentId,
      complete: call.complete,
      via: "bash",
    });
  });
  return calls;
}

export function collectToolCalls(events: OmpEvent[]): ToolCall[] {
  const marks = promptMarks(events);
  const entries = new Map<string, CallEntry>();

  for (const event of events) {
    const toolFrame = toolFrameFromEvent(event);
    if (toolFrame === null) {
      continue;
    }
    const { subagentId, frame } = toolFrame;
    const toolCallId = frame.toolCallId;
    if (typeof toolCallId !== "string") {
      continue;
    }
    const key = JSON.stringify([subagentId, toolCallId]);
    const seq = typeof event.seq === "number" ? event.seq : null;
    const toolName = typeof frame.toolName === "string" ? frame.toolName : "";

    if (frame.type === "tool_execution_start") {
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = {
          toolCallId,
          name: toolName,
          input: frame.args === undefined ? null : frame.args,
          result: null,
          isError: null,
          startedAt: event.at,
          endedAt: null,
          startSeq: seq,
          endSeq: null,
          subagentId,
          complete: false,
        };
        entries.set(key, entry);
      } else if (entry.name.length === 0) {
        entry.name = toolName;
      }
      continue;
    }

    let entry = entries.get(key);
    if (entry === undefined) {
      entry = {
        toolCallId,
        name: toolName,
        input: null,
        result: null,
        isError: null,
        startedAt: null,
        endedAt: null,
        startSeq: null,
        endSeq: null,
        subagentId,
        complete: false,
      };
      entries.set(key, entry);
    } else if (entry.name.length === 0) {
      entry.name = toolName;
    }
    entry.result = frame.result === undefined ? null : frame.result;
    entry.isError =
      typeof frame.isError === "boolean" ? frame.isError : null;
    entry.endedAt = event.at;
    entry.endSeq = seq;
    entry.complete = true;
  }

  const sorted = [...entries.values()].sort(
    (left, right) => (left.startSeq ?? left.endSeq ?? 0) - (right.startSeq ?? right.endSeq ?? 0),
  );
  const calls: ToolCall[] = [];
  for (const entry of sorted) {
    const seq = entry.startSeq ?? entry.endSeq ?? 0;
    const call: ToolCall = {
      toolCallId: entry.toolCallId,
      name: entry.name,
      input: entry.input,
      result: entry.result,
      isError: entry.isError,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      seq,
      promptId: promptIdBefore(marks, seq),
      subagentId: entry.subagentId,
      complete: entry.complete,
    };
    calls.push(call);
    if (call.complete && call.name === "bash") {
      calls.push(...bashToolCommandCalls(call));
    }
  }
  return calls;
}

export type ToolExpectation =
  | { kind: "called"; name: string; args?: Record<string, unknown> }
  | { kind: "no_error" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputContains(input: unknown, expected: Record<string, unknown>): boolean {
  if (!isPlainObject(input)) {
    return false;
  }
  return Object.entries(expected).every(
    ([key, value]) =>
      Object.prototype.hasOwnProperty.call(input, key) &&
      isDeepStrictEqual(input[key], value),
  );
}

function describeCall(call: ToolCall): string {
  return `${call.name} ${call.toolCallId} ${JSON.stringify(call.input)}`;
}

function expectationName(expectation: ToolExpectation): string {
  if (expectation.kind === "no_error") {
    return "tools: no error";
  }
  return expectation.args === undefined
    ? `tools: called ${expectation.name}`
    : `tools: called ${expectation.name} with ${JSON.stringify(expectation.args)}`;
}

export interface ExpectationResult {
  name: string;
  passed: boolean;
  detail: string;
}

/** On a truncated log, ends the detail of a failed expectation by naming the cut. */
export function nameCut(
  result: ExpectationResult,
  truncated: EvidenceTruncated | null,
): ExpectationResult {
  return result.passed || truncated === null
    ? result
    : { ...result, detail: `${result.detail}; evidence log truncated at seq ${truncated.seq}` };
}

export function checkToolExpectations(
  calls: ToolCall[],
  expectations: ToolExpectation[],
  truncated: EvidenceTruncated | null = null,
): ExpectationResult[] {
  return expectations.map((expectation) =>
    nameCut(checkToolExpectation(calls, expectation, truncated), truncated),
  );
}

function checkToolExpectation(
  calls: ToolCall[],
  expectation: ToolExpectation,
  truncated: EvidenceTruncated | null,
): ExpectationResult {
  const name = expectationName(expectation);
  // A dropped event may have held the missing evidence, so speak only of what is stored.
  const stored = truncated === null ? "" : "stored ";
  if (expectation.kind === "no_error") {
    const failed = calls.filter((call) => call.isError === true);
    if (failed.length > 0) {
      return {
        name,
        passed: false,
        detail: `calls with isError true: ${failed.map((call) => call.toolCallId).join(", ")}`,
      };
    }
    // A dropped event may have held a failing call, so absence proves nothing.
    return { name, passed: truncated === null, detail: `no ${stored}call has isError true` };
  }
  const named = calls.filter((call) => call.name === expectation.name);
  if (expectation.args === undefined) {
    const matched = named[0];
    if (matched === undefined) {
      return { name, passed: false, detail: `no ${stored}call named ${expectation.name}` };
    }
    return { name, passed: true, detail: `found call ${matched.toolCallId}` };
  }
  if (named.length === 0) {
    return { name, passed: false, detail: `no ${stored}call named ${expectation.name}` };
  }
  const expectedArgs = expectation.args;
  const matched = named.find((call) =>
    inputContains(call.input, expectedArgs),
  );
  if (matched === undefined) {
    return {
      name,
      passed: false,
      detail: `no ${stored}call named ${expectation.name} matched ${JSON.stringify(expectation.args)}; calls seen: ${named.map(describeCall).join("; ")}`,
    };
  }
  return { name, passed: true, detail: `matched call ${matched.toolCallId}` };
}
