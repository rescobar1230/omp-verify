import { readFileSync } from "node:fs";
import { VerifyError } from "../../core/errors.ts";

export interface UiAnswerEntry {
  method: string;
  match?: { title?: string; message?: string };
  answer: Record<string, unknown>;
}

export const DIALOG_METHODS: readonly string[] = [
  "select",
  "confirm",
  "input",
  "editor",
  "ask",
  "form",
];

export const PRESENTATION_METHODS: readonly string[] = [
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
];

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function invalidEntry(index: number, detail: string): VerifyError {
  return new VerifyError(
    "usage",
    `Invalid answers entry at index ${index}: ${detail}`,
    "omp-verify omp prompt --help",
  );
}

const ANSWER_KEYS: readonly string[] = [
  "value",
  "confirmed",
  "cancelled",
  "answers",
  "data",
];

export function parseAnswerEntries(value: unknown): UiAnswerEntry[] {
  if (!Array.isArray(value)) {
    throw new VerifyError(
      "usage",
      "Answers must be a JSON array",
      "omp-verify omp prompt --help",
    );
  }
  const entries: UiAnswerEntry[] = [];
  for (const [index, item] of value.entries()) {
    const object = asObject(item);
    if (object === null) {
      throw invalidEntry(index, "entry must be an object");
    }
    if (typeof object.method !== "string" || object.method.length === 0) {
      throw invalidEntry(index, "method must be a non-empty string");
    }
    let match: UiAnswerEntry["match"];
    if (object.match !== undefined) {
      const matchObject = asObject(object.match);
      if (matchObject === null) {
        throw invalidEntry(index, "match must be an object");
      }
      const title = matchObject.title;
      const message = matchObject.message;
      if (title !== undefined && typeof title !== "string") {
        throw invalidEntry(index, "match.title must be a string");
      }
      if (message !== undefined && typeof message !== "string") {
        throw invalidEntry(index, "match.message must be a string");
      }
      if (title !== undefined || message !== undefined) {
        match = {};
        if (title !== undefined) {
          match.title = title;
        }
        if (message !== undefined) {
          match.message = message;
        }
      }
    }
    const answer = asObject(object.answer);
    if (answer === null) {
      throw invalidEntry(index, "answer must be an object");
    }
    const keys = Object.keys(answer);
    const onlyKey = keys.length === 1 ? keys[0] : undefined;
    if (onlyKey === undefined || !ANSWER_KEYS.includes(onlyKey)) {
      throw invalidEntry(
        index,
        "answer must have exactly one key: value, confirmed, cancelled, answers, or data",
      );
    }
    if (onlyKey === "cancelled" && answer.cancelled !== true) {
      throw invalidEntry(index, "answer.cancelled must be true");
    }
    const entry: UiAnswerEntry = { method: object.method, answer: { ...answer } };
    if (match !== undefined) {
      entry.match = match;
    }
    entries.push(entry);
  }
  return entries;
}

export function loadAnswers(path: string): UiAnswerEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "usage",
      `Cannot read answers file ${path}: ${reason}`,
      "omp-verify omp prompt --help",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "usage",
      `Answers file ${path} is not valid JSON: ${reason}`,
      "omp-verify omp prompt --help",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new VerifyError(
      "usage",
      `Answers file ${path} must be a JSON array`,
      "omp-verify omp prompt --help",
    );
  }
  return parseAnswerEntries(parsed);
}

export function pickAnswer(
  entries: UiAnswerEntry[],
  used: Set<number>,
  request: Record<string, unknown>,
): { index: number; answer: Record<string, unknown> } | null {
  const method = typeof request.method === "string" ? request.method : "";
  if (method.length === 0) {
    return null;
  }
  for (let index = 0; index < entries.length; index += 1) {
    if (used.has(index)) {
      continue;
    }
    const entry = entries[index];
    if (entry === undefined || entry.method !== method) {
      continue;
    }
    const match = entry.match;
    if (match !== undefined) {
      if (match.title !== undefined) {
        const title = request.title;
        if (typeof title !== "string" || !title.includes(match.title)) {
          continue;
        }
      }
      if (match.message !== undefined) {
        const message = request.message;
        if (typeof message !== "string" || !message.includes(match.message)) {
          continue;
        }
      }
    }
    return { index, answer: entry.answer };
  }
  return null;
}
