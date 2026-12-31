import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendEventLine, writeSummary, type Summary } from "../../core/evidence.ts";
import { VerifyError } from "../../core/errors.ts";
import { summarizeOmpRun } from "../../core/omp-summary.ts";
import { reduceMessageUpdate } from "../../core/message-update.ts";
import { readRun, type RunState } from "../../core/run-store.ts";
import { FrameDecoder } from "./frame-decoder.ts";
import { BACKSTOP_GRACE_SEC, capHit, nextBackstopDelayMs, type Caps } from "./caps.ts";
import type { HostResponse } from "./host-client.ts";
import { createLogLimit } from "./log-limit.ts";
import { ompEnv } from "./isolation.ts";
import { readEvents } from "./record.ts";
import { forEachEvent } from "./event-log.ts";
import {
  DIALOG_METHODS,
  parseAnswerEntries,
  pickAnswer,
  type UiAnswerEntry,
} from "./ui-answers.ts";

export interface RunHostOptions {
  root: string;
  runId: string;
  ompBin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  caps: Caps;
  maxLogBytes: number;
}

interface OmpExitInfo {
  code: number | null;
  signal: string | null;
}

interface PendingRpc {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface FrameWaiter {
  match: { type: string; id?: string };
  afterSeq: number;
  timer: NodeJS.Timeout;
  finish: (value: { seq: number; frame: Record<string, unknown> } | { timedOut: true }) => void;
}

const RUN_HOST_CONFIG_ENV = "OMP_VERIFY_RUN_HOST_CONFIG";

function readDriverVersion(): string {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function backstopGraceSec(env: NodeJS.ProcessEnv): number {
  const raw = env.OMP_VERIFY_BACKSTOP_GRACE_SEC;
  if (raw === undefined || raw.length === 0) {
    return BACKSTOP_GRACE_SEC;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : BACKSTOP_GRACE_SEC;
}

function parseHostCaps(value: unknown): Caps | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const maxCostUsd = record.maxCostUsd;
  const maxTimeSec = record.maxTimeSec;
  if (
    typeof maxCostUsd !== "number" ||
    !Number.isFinite(maxCostUsd) ||
    maxCostUsd <= 0 ||
    typeof maxTimeSec !== "number" ||
    !Number.isFinite(maxTimeSec) ||
    maxTimeSec <= 0
  ) {
    return null;
  }
  const sourceRecord =
    typeof record.source === "object" &&
    record.source !== null &&
    !Array.isArray(record.source)
      ? (record.source as Record<string, unknown>)
      : null;
  const cost = sourceRecord?.cost;
  const time = sourceRecord?.time;
  if (
    (cost !== "option" && cost !== "config" && cost !== "default") ||
    (time !== "option" && time !== "config" && time !== "default")
  ) {
    return null;
  }
  return { maxCostUsd, maxTimeSec, source: { cost, time } };
}

function toHostError(error: unknown, runId: string): HostResponse {
  if (error instanceof VerifyError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      fix: error.fix,
      ...(error.context === undefined ? {} : { context: error.context }),
    };
  }
  return {
    ok: false,
    code: "precondition",
    message: errorMessage(error),
    fix: `omp-verify evidence --run ${runId}`,
  };
}

export async function runHost(opts: RunHostOptions): Promise<void> {
  const runDir = join(opts.root, "runs", opts.runId);
  const evidenceDir = join(runDir, "evidence");
  const scratchDir = join(runDir, "scratch");
  const socketPath = join(runDir, "host.sock");
  const driverVersion = readDriverVersion();

  let seq = readEvents(evidenceDir).reduce(
    (max, event) => (typeof event.seq === "number" && event.seq > max ? event.seq : max),
    0,
  );
  const eventsPath = join(evidenceDir, "events.jsonl");
  const appendLimited = createLogLimit(
    opts.maxLogBytes,
    statSync(eventsPath, { throwIfNoEntry: false })?.size ?? 0,
    (line) => appendEventLine(evidenceDir, line),
  );
  let phase: "starting" | "ready" | "exited" = "starting";
  let everReady = false;
  let negotiationStarted = false;
  let negotiationError: { command: string; error: string } | null = null;
  let ompPid: number | null = null;
  let ompExit: OmpExitInfo | null = null;
  let omp: ChildProcessWithoutNullStreams | null = null;
  let stderrTail: string[] = [];
  let errBuffer = "";
  let stopPending = false;
  let shuttingDown = false;
  let server: Server | null = null;
  const connections = new Set<Socket>();
  let answers: UiAnswerEntry[] = [];
  let usedAnswers = new Set<number>();
  let inFlightPromptId: string | null = null;
  let backstopTimer: NodeJS.Timeout | null = null;
  let backstopFired = false;
  let ompSpawnedAt: string | null = null;
  let rpcCounter = 0;
  let pendingRpc = new Map<string, PendingRpc>();
  let exitWaiters = new Set<(info: OmpExitInfo) => void>();
  const frameWaiters = new Set<FrameWaiter>();
  const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>();

  function currentState(): RunState {
    return readRun(opts.root, opts.runId);
  }

  function logEvent(type: string, fields: Record<string, unknown> = {}, bulk = false): number {
    seq += 1;
    const event = { type, at: new Date().toISOString(), seq, ...fields };
    if (appendLimited(event, bulk) === "truncated") {
      // So that `evidence` shows the cut while the run is still live.
      rebuildSummary();
    }
    return seq;
  }

  function appendRecord(event: { type: string } & Record<string, unknown>): number {
    seq += 1;
    appendLimited({ ...event, at: new Date().toISOString(), seq }, false);
    return seq;
  }

  function rebuildSummary(): Summary {
    const summary = summarizeOmpRun(currentState(), readEvents(evidenceDir), driverVersion);
    writeSummary(evidenceDir, summary);
    return summary;
  }

  function shutdown(): void {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (backstopTimer !== null) {
      clearTimeout(backstopTimer);
      backstopTimer = null;
    }
    for (const waiter of frameWaiters) {
      clearTimeout(waiter.timer);
    }
    frameWaiters.clear();
    for (const entry of pendingRpc.values()) {
      clearTimeout(entry.timer);
    }
    pendingRpc.clear();
    for (const waiter of exitWaiters) {
      exitWaiters.delete(waiter);
    }
    if (server !== null) {
      try {
        server.close();
      } catch {
        // Server already closed.
      }
    }
    for (const connection of connections) {
      connection.destroy();
    }
    connections.clear();
    try {
      unlinkSync(socketPath);
    } catch {
      // Socket already removed.
    }
    resolveDone();
  }

  function statusData(): Record<string, unknown> {
    return {
      state: phase,
      ready: everReady,
      ompPid,
      ...(ompExit === null ? {} : { ompExit }),
      ...(negotiationError === null ? {} : { negotiationError }),
      ...(everReady ? {} : { stderrTail }),
    };
  }

  function evaluateFrameWaiters(frameSeq: number, frame: Record<string, unknown>): void {
    for (const waiter of [...frameWaiters]) {
      if (frameSeq <= waiter.afterSeq) {
        continue;
      }
      if (frame.type !== waiter.match.type) {
        continue;
      }
      if (waiter.match.id !== undefined && frame.id !== waiter.match.id) {
        continue;
      }
      clearTimeout(waiter.timer);
      frameWaiters.delete(waiter);
      waiter.finish({ seq: frameSeq, frame });
    }
  }

  interface SendCommandResult {
    frame: Record<string, unknown>;
    commandSeq: number;
  }

  async function sendCommand(
    command: Record<string, unknown>,
    timeoutMs = 10000,
  ): Promise<SendCommandResult> {
    if (ompExit !== null || omp === null || !omp.stdin.writable) {
      throw new VerifyError(
        "precondition",
        `omp exited with code ${ompExit?.code ?? "null"}`,
        `omp-verify evidence --run ${opts.runId}`,
      );
    }
    const id = typeof command.id === "string" ? command.id : `req_${++rpcCounter}`;
    const full = { ...command, id };
    const commandSeq = logEvent("rpc_in", { command: full });
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(
        new VerifyError(
          "check_failed",
          `Timed out waiting for response to ${typeof command.type === "string" ? command.type : "command"}`,
          `omp-verify evidence --run ${opts.runId}`,
          { responseTimeout: true },
        ),
      );
    }, timeoutMs);
    pendingRpc.set(id, {
      resolve: (frame) => {
        clearTimeout(timer);
        pendingRpc.delete(id);
        resolve(frame);
      },
      reject: (error) => {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(error);
      },
      timer,
    });
    omp.stdin.write(`${JSON.stringify(full)}\n`);
    return { frame: await promise, commandSeq };
  }

  async function negotiate(): Promise<void> {
    negotiationStarted = true;
    let negotiateResponse: Record<string, unknown>;
    try {
      negotiateResponse = (
        await sendCommand({ type: "negotiate_protocol", protocolVersion: 2 }, 10000)
      ).frame;
    } catch (error) {
      if (ompExit === null) {
        negotiationError = { command: "negotiate_protocol", error: errorMessage(error) };
      }
      return;
    }
    if (negotiateResponse.success !== true) {
      negotiationError = {
        command: "negotiate_protocol",
        error:
          typeof negotiateResponse.error === "string"
            ? negotiateResponse.error
            : "negotiate_protocol failed",
      };
      return;
    }
    let subscriptionResponse: Record<string, unknown>;
    try {
      subscriptionResponse = (
        await sendCommand(
          { type: "set_subagent_subscription", level: "events" },
          10000,
        )
      ).frame;
    } catch (error) {
      if (ompExit === null) {
        negotiationError = {
          command: "set_subagent_subscription",
          error: errorMessage(error),
        };
      }
      return;
    }
    if (subscriptionResponse.success !== true) {
      negotiationError = {
        command: "set_subagent_subscription",
        error:
          typeof subscriptionResponse.error === "string"
            ? subscriptionResponse.error
            : "set_subagent_subscription failed",
      };
      return;
    }
    phase = "ready";
    everReady = true;
  }

  function writeOmpCommand(command: Record<string, unknown>): void {
    if (omp !== null && ompExit === null && omp.stdin.writable) {
      omp.stdin.write(`${JSON.stringify(command)}\n`);
    }
  }

  function handleUiRequest(frame: Record<string, unknown>): void {
    if (frame.type !== "extension_ui_request") {
      return;
    }
    const requestId = typeof frame.id === "string" ? frame.id : "";
    const method = typeof frame.method === "string" ? frame.method : "";
    if (DIALOG_METHODS.includes(method)) {
      const picked = pickAnswer(answers, usedAnswers, frame);
      if (picked !== null) {
        usedAnswers.add(picked.index);
        logEvent("ui_answer", { requestId, entryIndex: picked.index });
        writeOmpCommand({
          type: "extension_ui_response",
          id: requestId,
          ...picked.answer,
        });
        return;
      }
      logEvent("ui_unanswered", { request: frame });
      writeOmpCommand({
        type: "extension_ui_response",
        id: requestId,
        cancelled: true,
      });
      return;
    }
    logEvent("ui_presentation", { requestId, method }, true);
  }

  function handleFrame(frame: Record<string, unknown>): void {
    // Decided before the response resolves its pending request and removes it.
    const alwaysStored =
      frame.type === "ready" ||
      frame.type === "prompt_result" ||
      frame.type === "session_settled" ||
      (frame.type === "response" && typeof frame.id === "string" && pendingRpc.has(frame.id)) ||
      (frame.type === "extension_error" && phase === "starting");
    // The log keeps the reduced frame; live waiters and pending requests get the full one.
    const stored = reduceMessageUpdate(frame);
    const frameSeq = logEvent(
      "rpc_out",
      stored === frame ? { frame } : { frame: stored, reduced: true },
      !alwaysStored,
    );
    evaluateFrameWaiters(frameSeq, frame);
    if (frame.type === "response" && typeof frame.id === "string") {
      const entry = pendingRpc.get(frame.id);
      if (entry !== undefined) {
        entry.resolve(frame);
      }
      if (
        frame.command === "prompt" &&
        frame.success === false &&
        frame.id === inFlightPromptId
      ) {
        inFlightPromptId = null;
      }
    }
    handleUiRequest(frame);
    if (frame.type === "ready" && phase === "starting" && !negotiationStarted) {
      void negotiate();
    }
  }

  function finishExit(code: number | null, signal: string | null): void {
    if (ompExit !== null) {
      return;
    }
    if (backstopTimer !== null) {
      clearTimeout(backstopTimer);
      backstopTimer = null;
    }
    if (errBuffer.length > 0) {
      stderrTail = [...stderrTail, errBuffer].slice(-20);
      errBuffer = "";
    }
    ompExit = { code, signal };
    phase = "exited";
    inFlightPromptId = null;
    const exitAt = new Date().toISOString();
    logEvent("omp_exit", { code, signal });
    if (
      !backstopFired &&
      ompSpawnedAt !== null &&
      capHit(null, { at: exitAt }, ompSpawnedAt, opts.caps) === "time"
    ) {
      logEvent("cap_hit", { cap: "time", by: "omp" });
    }
    rebuildSummary();
    for (const entry of [...pendingRpc.values()]) {
      entry.reject(
        new VerifyError(
          "precondition",
          `omp exited with code ${code ?? "null"}`,
          `omp-verify evidence --run ${opts.runId}`,
        ),
      );
    }
    pendingRpc = new Map();
    for (const waiter of [...exitWaiters]) {
      waiter(ompExit);
    }
    exitWaiters = new Set();
    if (everReady && !stopPending) {
      shutdown();
    }
  }

  function waitForOmpExit(): Promise<OmpExitInfo> {
    if (ompExit !== null) {
      return Promise.resolve(ompExit);
    }
    const { promise, resolve } = Promise.withResolvers<OmpExitInfo>();
    exitWaiters.add(resolve);
    return promise;
  }

  function waitForOmpExitWithTimeout(timeoutMs: number): Promise<boolean> {
    if (ompExit !== null) {
      return Promise.resolve(true);
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiter = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      exitWaiters.delete(waiter);
      resolve(false);
    }, timeoutMs);
    exitWaiters.add(waiter);
    return promise;
  }

  async function handleStop(
    timeoutMs: number,
  ): Promise<{ response: HostResponse; shutdownAfter: boolean }> {
    if (ompExit !== null) {
      const summary = rebuildSummary();
      return {
        response: {
          ok: true,
          data: { runId: opts.runId, ompExit, summary },
        },
        shutdownAfter: everReady,
      };
    }
    stopPending = true;
    try {
      omp?.stdin.end();
    } catch {
      // Stdin already closed.
    }
    const exited = await waitForOmpExitWithTimeout(timeoutMs);
    if (exited) {
      const summary = rebuildSummary();
      return {
        response: {
          ok: true,
          data: { runId: opts.runId, ompExit, summary },
        },
        shutdownAfter: true,
      };
    }
    if (ompPid !== null) {
      try {
        process.kill(-ompPid, "SIGTERM");
      } catch {
        // Process group already gone.
      }
      const termExited = await waitForOmpExitWithTimeout(2000);
      if (!termExited) {
        try {
          process.kill(-ompPid, "SIGKILL");
        } catch {
          // Process group already gone.
        }
        await waitForOmpExitWithTimeout(2000);
      }
    }
    const summary = rebuildSummary();
    const data = {
      runId: opts.runId,
      ompExit: ompExit ?? { code: null, signal: "SIGKILL" },
      summary,
    };
    return {
      response: {
        ok: false,
        code: "check_failed",
        message: `omp did not exit within ${timeoutMs / 1000}s after stdin close`,
        fix: `omp-verify evidence --run ${opts.runId}`,
        context: data,
      },
      shutdownAfter: true,
    };
  }

  function usageError(message: string): HostResponse {
    return {
      ok: false,
      code: "usage",
      message,
      fix: `omp-verify evidence --run ${opts.runId}`,
    };
  }

  function inFlightPromptResponse(promptId: string): HostResponse {
    return {
      ok: false,
      code: "precondition",
      message: `A prompt is already in flight for this run: ${promptId}`,
      fix: `wait for it, or omp-verify omp stop --run ${opts.runId}`,
    };
  }

  async function handleRequest(
    raw: unknown,
  ): Promise<{ response: HostResponse; shutdownAfter: boolean }> {
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      !("op" in raw) ||
      typeof raw.op !== "string"
    ) {
      return {
        response: usageError("Host request must be an object with a string op"),
        shutdownAfter: false,
      };
    }
    const req = raw;
    switch (req.op) {
      case "status":
        return { response: { ok: true, data: statusData() }, shutdownAfter: false };
      case "rpc": {
        if (!("command" in req) || typeof req.command !== "object" || req.command === null || Array.isArray(req.command)) {
          return {
            response: usageError("rpc requires a command object"),
            shutdownAfter: false,
          };
        }
        const command: Record<string, unknown> = { ...req.command };
        if (command.type === "prompt") {
          if (inFlightPromptId !== null) {
            return {
              response: inFlightPromptResponse(inFlightPromptId),
              shutdownAfter: false,
            };
          }
          const promptId =
            typeof command.id === "string" ? command.id : `req_${++rpcCounter}`;
          command.id = promptId;
          inFlightPromptId = promptId;
        }
        const timeoutMs =
          "timeoutMs" in req && typeof req.timeoutMs === "number" ? req.timeoutMs : 10000;
        try {
          const { frame, commandSeq } = await sendCommand(command, timeoutMs);
          return {
            response: { ok: true, data: { ...frame, commandSeq } },
            shutdownAfter: false,
          };
        } catch (error) {
          if (command.type === "prompt" && ompExit !== null) {
            inFlightPromptId = null;
          }
          return {
            response: toHostError(error, opts.runId),
            shutdownAfter: false,
          };
        }
      }
      case "waitFrame": {
        if (
          !("match" in req) ||
          typeof req.match !== "object" ||
          req.match === null ||
          Array.isArray(req.match) ||
          !("type" in req.match) ||
          typeof req.match.type !== "string"
        ) {
          return {
            response: usageError("waitFrame requires match.type"),
            shutdownAfter: false,
          };
        }
        const match: { type: string; id?: string } = { type: req.match.type };
        if ("id" in req.match && typeof req.match.id === "string") {
          match.id = req.match.id;
        }
        const afterSeq =
          "afterSeq" in req && typeof req.afterSeq === "number" ? req.afterSeq : 0;
        const timeoutMs =
          "timeoutMs" in req && typeof req.timeoutMs === "number" ? req.timeoutMs : 10000;
        // Raw events, not readEvents: the reply carries the frame as stored.
        let logged: { seq: number; frame: Record<string, unknown> } | null = null;
        forEachEvent(eventsPath, (event) => {
          if (
            logged !== null ||
            typeof event.seq !== "number" ||
            event.seq <= afterSeq ||
            event.type !== "rpc_out" ||
            typeof event.frame !== "object" ||
            event.frame === null ||
            Array.isArray(event.frame)
          ) {
            return;
          }
          const frame: Record<string, unknown> = { ...event.frame };
          if (
            frame.type === match.type &&
            (match.id === undefined || frame.id === match.id)
          ) {
            logged = { seq: event.seq, frame };
          }
        });
        if (logged !== null) {
          return {
            response: { ok: true, data: logged },
            shutdownAfter: false,
          };
        }
        const { promise, resolve } = Promise.withResolvers<
          { seq: number; frame: Record<string, unknown> } | { timedOut: true }
        >();
        const waiter: FrameWaiter = {
          match,
          afterSeq,
          finish: resolve,
          timer: setTimeout(() => {
            frameWaiters.delete(waiter);
            resolve({ timedOut: true });
          }, timeoutMs),
        };
        frameWaiters.add(waiter);
        const data = await promise;
        return { response: { ok: true, data }, shutdownAfter: false };
      }
      case "stop": {
        const timeoutMs =
          "timeoutMs" in req && typeof req.timeoutMs === "number" ? req.timeoutMs : 10000;
        return await handleStop(timeoutMs);
      }
      case "record": {
        if (
          !("event" in req) ||
          typeof req.event !== "object" ||
          req.event === null ||
          Array.isArray(req.event) ||
          !("type" in req.event) ||
          typeof req.event.type !== "string"
        ) {
          return {
            response: usageError("record requires an event with a string type"),
            shutdownAfter: false,
          };
        }
        const eventType = req.event.type;
        const event: { type: string } & Record<string, unknown> = {
          ...req.event,
          type: eventType,
        };
        if (
          (eventType === "command" && event.command === "prompt") ||
          eventType === "prompt_timeout"
        ) {
          if (
            typeof event.promptId === "string" &&
            event.promptId === inFlightPromptId
          ) {
            inFlightPromptId = null;
          }
        }
        const eventSeq = appendRecord(event);
        rebuildSummary();
        return {
          response: { ok: true, data: { seq: eventSeq } },
          shutdownAfter: false,
        };
      }
      case "setAnswers": {
        if (inFlightPromptId !== null) {
          return {
            response: inFlightPromptResponse(inFlightPromptId),
            shutdownAfter: false,
          };
        }
        let entries: UiAnswerEntry[];
        try {
          entries = parseAnswerEntries("entries" in req ? req.entries : undefined);
        } catch (error) {
          return {
            response: usageError(errorMessage(error)),
            shutdownAfter: false,
          };
        }
        answers = entries;
        usedAnswers = new Set<number>();
        return {
          response: { ok: true, data: { count: answers.length } },
          shutdownAfter: false,
        };
      }
      default:
        return {
          response: usageError(`Unknown host op: ${req.op}`),
          shutdownAfter: false,
        };
    }
  }

  async function runBackstop(): Promise<void> {
    backstopTimer = null;
    if (ompExit !== null || ompPid === null) {
      return;
    }
    backstopFired = true;
    logEvent("cap_hit", { cap: "time", by: "driver" });
    try {
      omp?.stdin.end();
    } catch {
      // Stdin already closed.
    }
    let exited = await waitForOmpExitWithTimeout(5000);
    if (!exited && ompExit === null) {
      try {
        process.kill(-ompPid, "SIGTERM");
      } catch {
        // Process group already gone.
      }
      exited = await waitForOmpExitWithTimeout(2000);
      if (!exited && ompExit === null) {
        try {
          process.kill(-ompPid, "SIGKILL");
        } catch {
          // Process group already gone.
        }
        await waitForOmpExitWithTimeout(2000);
      }
    }
    rebuildSummary();
    shutdown();
  }

  function armBackstop(deadlineMs: number): void {
    if (ompExit !== null || shuttingDown) {
      return;
    }
    const delayMs = nextBackstopDelayMs(deadlineMs, Date.now());
    if (delayMs <= 0) {
      backstopTimer = null;
      void runBackstop();
      return;
    }
    backstopTimer = setTimeout(() => {
      backstopTimer = null;
      armBackstop(deadlineMs);
    }, delayMs);
  }

  function startOmp(): void {
    const child = spawn(opts.ompBin, opts.args, {
      cwd: scratchDir,
      env: opts.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    omp = child;
    ompPid = child.pid ?? null;
    const spawnedMs = Date.now();
    ompSpawnedAt = new Date(spawnedMs).toISOString();
    const graceSec = backstopGraceSec(opts.env);
    const backstopDeadlineMs =
      spawnedMs + opts.caps.maxTimeSec * 1000 + graceSec * 1000;
    armBackstop(backstopDeadlineMs);
    const decoder = new FrameDecoder();
    let outBuffer = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outBuffer += chunk;
      let newline = outBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = outBuffer.slice(0, newline).replace(/\r$/, "");
        outBuffer = outBuffer.slice(newline + 1);
        for (const decoded of decoder.push(line)) {
          if (decoded.kind === "malformed") {
            logEvent("malformed_frame", { raw: decoded.raw, reason: decoded.reason }, true);
            continue;
          }
          handleFrame(decoded.frame);
        }
        newline = outBuffer.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errBuffer += chunk;
      let newline = errBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = errBuffer.slice(0, newline).replace(/\r$/, "");
        errBuffer = errBuffer.slice(newline + 1);
        stderrTail = [...stderrTail, line].slice(-20);
        newline = errBuffer.indexOf("\n");
      }
    });

    child.on("error", (error) => {
      stderrTail = [...stderrTail, error.message].slice(-20);
      finishExit(null, null);
    });
    child.on("close", (code, signal) => {
      finishExit(code, signal);
    });
  }

  const handleSignal = (): void => {
    if (ompPid !== null && ompExit === null) {
      try {
        process.kill(-ompPid, "SIGKILL");
      } catch {
        // Process group already gone.
      }
    }
    shutdown();
  };
  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);

  server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => {
      connections.delete(socket);
    });
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (handled) {
        return;
      }
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      handled = true;
      const line = buffer.slice(0, newline);
      let request: unknown;
      try {
        request = JSON.parse(line);
      } catch {
        socket.end(
          `${JSON.stringify({
            ok: false,
            code: "usage",
            message: "Invalid JSON host request",
            fix: `omp-verify evidence --run ${opts.runId}`,
          } satisfies HostResponse)}\n`,
        );
        return;
      }
      void handleRequest(request).then(({ response, shutdownAfter }) => {
        socket.end(`${JSON.stringify(response)}\n`, () => {
          if (shutdownAfter) {
            shutdown();
          }
        });
      });
    });
    socket.on("error", () => {
      // Connection closed by the client.
    });
  });

  try {
    unlinkSync(socketPath);
  } catch {
    // No stale socket.
  }
  server.listen(socketPath, startOmp);
  await done;
}

const entryPath = process.argv[1];
if (
  entryPath !== undefined &&
  pathToFileURL(resolve(entryPath)).href === import.meta.url
) {
  const root = process.argv[2];
  const runId = process.argv[3];
  const rawConfig = process.env[RUN_HOST_CONFIG_ENV];
  if (root === undefined || runId === undefined || rawConfig === undefined) {
    throw new Error("run-host requires <root> <runId> and OMP_VERIFY_RUN_HOST_CONFIG");
  }
  const config: unknown = JSON.parse(rawConfig);
  if (
    typeof config !== "object" ||
    config === null ||
    Array.isArray(config) ||
    !("ompBin" in config) ||
    typeof config.ompBin !== "string" ||
    !("args" in config) ||
    !Array.isArray(config.args) ||
    !config.args.every((arg) => typeof arg === "string")
  ) {
    throw new Error("OMP_VERIFY_RUN_HOST_CONFIG must hold ompBin and string[] args");
  }
  const caps = parseHostCaps("caps" in config ? config.caps : undefined);
  if (caps === null) {
    throw new Error("OMP_VERIFY_RUN_HOST_CONFIG must hold caps");
  }
  const maxLogBytes = "maxLogBytes" in config ? config.maxLogBytes : undefined;
  if (typeof maxLogBytes !== "number" || !Number.isSafeInteger(maxLogBytes) || maxLogBytes <= 0) {
    throw new Error("OMP_VERIFY_RUN_HOST_CONFIG must hold maxLogBytes");
  }
  const args: string[] = config.args.map((arg: unknown) => String(arg));
  const env = ompEnv(process.env, runId);
  delete env[RUN_HOST_CONFIG_ENV];
  await runHost({ root, runId, ompBin: config.ompBin, args, env, caps, maxLogBytes });
}
