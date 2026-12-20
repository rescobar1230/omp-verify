import { isDeepStrictEqual } from "node:util";
import { VerifyError } from "./errors.ts";

export interface StateView {
  contextUsage: {
    tokens: number | null;
    contextWindow: number | null;
    percent: number | null;
  } | null;
  queue: { steering: string[]; followUp: string[]; count: number };
  isSettled: boolean | null;
  isStreaming: boolean | null;
  hasPendingAsyncWork: boolean | null;
  todoPhases: {
    name: string | null;
    tasks: { content: string | null; status: string | null }[];
  }[];
  model: { provider: string; id: string } | null;
  thinkingLevel: string | null;
  sessionId: string | null;
  raw: unknown;
}

export interface StateExpectation {
  path: string;
  op: "=" | "!=" | ">=" | "<=" | ">" | "<";
  value: unknown;
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function toStateView(getStateData: unknown): StateView {
  const record = asRecord(getStateData) ?? {};
  const contextRecord = asRecord(record.contextUsage);
  const contextUsage =
    contextRecord === null
      ? null
      : {
          tokens: typeof contextRecord.tokens === "number" ? contextRecord.tokens : null,
          contextWindow:
            typeof contextRecord.contextWindow === "number"
              ? contextRecord.contextWindow
              : null,
          percent: typeof contextRecord.percent === "number" ? contextRecord.percent : null,
        };
  const queued = asRecord(record.queuedMessages);
  const steering = Array.isArray(queued?.steering)
    ? queued.steering.filter((entry): entry is string => typeof entry === "string")
    : [];
  const followUp = Array.isArray(queued?.followUp)
    ? queued.followUp.filter((entry): entry is string => typeof entry === "string")
    : [];
  const count =
    typeof record.queuedMessageCount === "number"
      ? record.queuedMessageCount
      : steering.length + followUp.length;
  const todoPhases = Array.isArray(record.todoPhases)
    ? record.todoPhases
        .map((phase) => asRecord(phase))
        .filter((phase): phase is Record<string, unknown> => phase !== null)
        .map((phase) => ({
          name: typeof phase.name === "string" ? phase.name : null,
          tasks: Array.isArray(phase.tasks)
            ? phase.tasks
                .map((task) => asRecord(task))
                .filter((task): task is Record<string, unknown> => task !== null)
                .map((task) => ({
                  content: typeof task.content === "string" ? task.content : null,
                  status: typeof task.status === "string" ? task.status : null,
                }))
            : [],
        }))
    : [];
  const modelRecord = asRecord(record.model);
  const model =
    modelRecord !== null &&
    typeof modelRecord.provider === "string" &&
    typeof modelRecord.id === "string"
      ? { provider: modelRecord.provider, id: modelRecord.id }
      : null;
  return {
    contextUsage,
    queue: { steering, followUp, count },
    isSettled: typeof record.isSettled === "boolean" ? record.isSettled : null,
    isStreaming: typeof record.isStreaming === "boolean" ? record.isStreaming : null,
    hasPendingAsyncWork:
      typeof record.hasPendingAsyncWork === "boolean"
        ? record.hasPendingAsyncWork
        : null,
    todoPhases,
    model,
    thinkingLevel: typeof record.thinkingLevel === "string" ? record.thinkingLevel : null,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
    raw: getStateData,
  };
}

const PATH_PATTERN = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

function malformedExpectation(text: string): VerifyError {
  return new VerifyError(
    "usage",
    `Malformed expectation ${text}; expected <path><op><value>, e.g. contextUsage.percent>=0.7`,
    "omp-verify omp state --help",
  );
}

export function parseStateExpectation(text: string): StateExpectation {
  const twoCharOps = [">=", "<=", "!="] as const;
  const oneCharOps = ["=", ">", "<"] as const;
  for (let index = 0; index < text.length; index += 1) {
    const pair = text.slice(index, index + 2);
    const twoChar = twoCharOps.find((op) => op === pair);
    if (twoChar !== undefined) {
      return buildExpectation(text, index, twoChar, index + 2);
    }
    const oneChar = oneCharOps.find((op) => op === text[index]);
    if (oneChar !== undefined) {
      return buildExpectation(text, index, oneChar, index + 1);
    }
  }
  throw malformedExpectation(text);
}

function buildExpectation(
  text: string,
  operatorIndex: number,
  op: StateExpectation["op"],
  valueIndex: number,
): StateExpectation {
  const path = text.slice(0, operatorIndex);
  const rawValue = text.slice(valueIndex);
  if (!PATH_PATTERN.test(path) || rawValue.length === 0) {
    throw malformedExpectation(text);
  }
  return { path, op, value: parseValue(rawValue), text };
}

function parseValue(rawValue: string): unknown {
  try {
    return JSON.parse(rawValue);
  } catch {
    return rawValue;
  }
}

function lookupPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) {
        return undefined;
      }
      current = current[Number(segment)];
    } else if (typeof current === "object" && current !== null) {
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, segment)) {
        return undefined;
      }
      current = record[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

export function checkStateExpectation(
  view: StateView,
  exp: StateExpectation,
): { name: string; passed: boolean; detail: string } {
  const actual = lookupPath(view, exp.path);
  const name = `state: ${exp.text}`;
  const detail = actual === undefined ? "undefined" : (JSON.stringify(actual) ?? "undefined");
  if (actual === undefined) {
    return { name, passed: false, detail };
  }
  switch (exp.op) {
    case "=":
      return { name, passed: isDeepStrictEqual(actual, exp.value), detail };
    case "!=":
      return { name, passed: !isDeepStrictEqual(actual, exp.value), detail };
    case ">":
    case ">=":
    case "<":
    case "<=": {
      if (typeof actual !== "number" || typeof exp.value !== "number") {
        return { name, passed: false, detail };
      }
      const passed =
        exp.op === ">"
          ? actual > exp.value
          : exp.op === ">="
            ? actual >= exp.value
            : exp.op === "<"
              ? actual < exp.value
              : actual <= exp.value;
      return { name, passed, detail };
    }
  }
}
