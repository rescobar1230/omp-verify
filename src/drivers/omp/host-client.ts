import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import type { ErrorCode } from "../../core/errors.ts";
import type { UiAnswerEntry } from "./ui-answers.ts";

export type HostRequest =
  | { op: "status" }
  | { op: "rpc"; command: Record<string, unknown>; timeoutMs?: number }
  | { op: "waitFrame"; match: { type: string; id?: string }; afterSeq: number; timeoutMs: number }
  | { op: "stop"; timeoutMs: number }
  | { op: "record"; event: { type: string } & Record<string, unknown> }
  | { op: "setAnswers"; entries: UiAnswerEntry[] };

export type HostResponse =
  | { ok: true; data: unknown }
  | { ok: false; code: ErrorCode; message: string; fix: string; context?: unknown };

function exitedRunError(socketPath: string): HostResponse | null {
  const runDir = dirname(socketPath);
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  if (!existsSync(eventsPath)) {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(eventsPath, "utf8");
  } catch {
    return null;
  }
  let exit: { code: number | null; signal: string | null } | null = null;
  for (const line of text.split("\n")) {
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
      parsed.type === "omp_exit"
    ) {
      const code = "code" in parsed && typeof parsed.code === "number" ? parsed.code : null;
      const signal =
        "signal" in parsed && typeof parsed.signal === "string" ? parsed.signal : null;
      exit = { code, signal };
    }
  }
  if (exit === null) {
    return null;
  }
  const runId = basename(runDir);
  return {
    ok: false,
    code: "precondition",
    message: `omp exited with code ${exit.code ?? "null"}${exit.signal === null ? "" : ` (signal ${exit.signal})`}`,
    fix: `omp-verify evidence --run ${runId}`,
  };
}

function unavailableError(socketPath: string, detail: string): HostResponse {
  return (
    exitedRunError(socketPath) ?? {
      ok: false,
      code: "precondition",
      message: detail,
      fix: "omp-verify evidence --list",
    }
  );
}

export function hostRequest(socketPath: string, req: HostRequest): Promise<HostResponse> {
  const { promise, resolve } = Promise.withResolvers<HostResponse>();
  const socket = connect(socketPath);
  let buffer = "";
  let settled = false;
  const finish = (response: HostResponse): void => {
    if (settled) {
      return;
    }
    settled = true;
    socket.destroy();
    resolve(response);
  };
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    socket.write(`${JSON.stringify(req)}\n`);
  });
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline === -1) {
      return;
    }
    const line = buffer.slice(0, newline);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      finish({
        ok: false,
        code: "precondition",
        message: `Invalid run host response: ${line}`,
        fix: "omp-verify evidence --list",
      });
      return;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      !("ok" in parsed) ||
      typeof parsed.ok !== "boolean"
    ) {
      finish({
        ok: false,
        code: "precondition",
        message: `Unexpected run host response: ${line}`,
        fix: "omp-verify evidence --list",
      });
      return;
    }
    finish(parsed as HostResponse);
  });
  socket.on("error", (error) => {
    finish(unavailableError(socketPath, `Run host unavailable: ${error.message}`));
  });
  socket.on("close", () => {
    if (!settled) {
      finish(
        unavailableError(socketPath, "Run host closed the connection before responding"),
      );
    }
  });
  return promise;
}
