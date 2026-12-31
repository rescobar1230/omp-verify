import { randomBytes } from "node:crypto";
import { VerifyError } from "../../core/errors.ts";
import { findTruncation, type OmpEvent } from "../../core/omp-summary.ts";
import { runRoot, type RunState } from "../../core/run-store.ts";
import {
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_TIME_SEC,
  isCostCap,
} from "../../drivers/omp/caps.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { loadOmpRun, readEvents, recordEvent } from "../../drivers/omp/record.ts";
import {
  settleStep,
  toPromptResultFrame,
  type PromptResultFrame,
  type SettleState,
} from "../../drivers/omp/settle.ts";
import { loadAnswers, type UiAnswerEntry } from "../../drivers/omp/ui-answers.ts";
import { register } from "../registry.ts";

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function remainingMs(deadlineMs: number): number {
  return Math.max(1, deadlineMs - Date.now());
}

function timeCapError(
  maxTimeSec: number,
  data: Record<string, unknown>,
): VerifyError {
  return new VerifyError(
    "check_failed",
    `wall-clock cap of ${String(maxTimeSec)} s reached`,
    "raise --max-time or launch.maxTimeSec, then launch a new run",
    { ...data, cap: "time" },
  );
}

function costCapError(
  maxCostUsd: number,
  data: Record<string, unknown>,
): VerifyError {
  return new VerifyError(
    "check_failed",
    `spend cap of USD ${String(maxCostUsd)} reached`,
    "raise --max-cost or launch.maxCostUsd, then launch a new run",
    { ...data, cap: "cost" },
  );
}

function hasTimeCapHit(events: OmpEvent[]): boolean {
  return events.some(
    (event) => event.type === "cap_hit" && event.cap === "time",
  );
}

// UNCERTAIN: omp://rpc.md does not pin the AgentMessage content shape. Accept a
// string or an array of text parts, and tolerate a message wrapper object.
function assistantMessageFromEntry(entry: unknown): Record<string, unknown> | null {
  const object = asObject(entry);
  if (object === null) {
    return null;
  }
  const nested = asObject(object.message);
  if (nested !== null && typeof nested.role === "string") {
    return nested.role === "assistant" ? nested : null;
  }
  return object.role === "assistant" ? object : null;
}

function lastAssistantMessage(entries: unknown[]): Record<string, unknown> | null {
  let last: Record<string, unknown> | null = null;
  for (const entry of entries) {
    const message = assistantMessageFromEntry(entry);
    if (message !== null) {
      last = message;
    }
  }
  return last;
}

function extractMessageText(message: Record<string, unknown>): string | null {
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const texts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      texts.push(part);
      continue;
    }
    const object = asObject(part);
    if (object !== null && object.type === "text" && typeof object.text === "string") {
      texts.push(object.text);
    }
  }
  return texts.length === 0 ? null : texts.join("");
}

/**
 * The final assistant text stored between the prompt and its prompt_result, or
 * null when the log was cut before that result, because the text may be missing.
 */
function extractFinalText(
  events: OmpEvent[],
  fromSeq: number,
  resultSeq: number,
): string | null {
  const truncation = findTruncation(events);
  if (truncation !== null && truncation.seq < resultSeq) {
    return null;
  }
  let lastTerminalAgentEnd: Record<string, unknown> | null = null;
  let lastMessageEndText: string | null = null;
  for (const event of events) {
    if (
      typeof event.seq !== "number" ||
      event.seq <= fromSeq ||
      event.seq >= resultSeq ||
      event.type !== "rpc_out"
    ) {
      continue;
    }
    const frame = asObject(event.frame);
    if (frame === null) {
      continue;
    }
    if (frame.type === "agent_end" && frame.isTerminal !== false) {
      lastTerminalAgentEnd = frame;
    } else if (frame.type === "message_end") {
      const candidates = Array.isArray(frame.messages)
        ? frame.messages
        : asObject(frame.message) === null
          ? []
          : [frame.message];
      const message = lastAssistantMessage(candidates);
      if (message !== null) {
        lastMessageEndText = extractMessageText(message);
      }
    }
  }
  if (lastTerminalAgentEnd !== null) {
    const messages = Array.isArray(lastTerminalAgentEnd.messages)
      ? lastTerminalAgentEnd.messages
      : [];
    const message = lastAssistantMessage(messages);
    const text = message === null ? null : extractMessageText(message);
    if (text !== null) {
      return text;
    }
  }
  return lastMessageEndText;
}

interface PromptMetrics {
  malformedFrames: number;
  unusedAnswers: UiAnswerEntry[];
  unanswered: Record<string, unknown>[];
}

function unansweredUiError(
  metrics: PromptMetrics,
  data: Record<string, unknown>,
): VerifyError | null {
  if (metrics.unanswered.length === 0) {
    return null;
  }
  const request = metrics.unanswered[0] ?? {};
  const method = typeof request.method === "string" ? request.method : "unknown";
  const title = typeof request.title === "string" ? request.title : null;
  const suffix = title === null ? "" : ` "${title}"`;
  return new VerifyError(
    "check_failed",
    `Unanswered extension UI dialog: ${method}${suffix}`,
    `add an entry for ${method} to the --answers file`,
    data,
  );
}

function readPromptMetrics(
  events: OmpEvent[],
  fromSeq: number,
  toSeq: number,
  answers: UiAnswerEntry[],
): PromptMetrics {
  const used = new Set<number>();
  let malformedFrames = 0;
  const unanswered: Record<string, unknown>[] = [];
  for (const event of events) {
    if (
      typeof event.seq !== "number" ||
      event.seq <= fromSeq ||
      event.seq > toSeq
    ) {
      continue;
    }
    if (event.type === "malformed_frame") {
      malformedFrames += 1;
    } else if (event.type === "ui_answer" && typeof event.entryIndex === "number") {
      used.add(event.entryIndex);
    } else if (event.type === "ui_unanswered") {
      unanswered.push(asObject(event.request) ?? {});
    }
  }
  return {
    malformedFrames,
    unusedAnswers: answers.filter((_, index) => !used.has(index)),
    unanswered,
  };
}

interface PromptDataFields {
  agentInvoked: boolean;
  status: string | null;
  sessionSettled: boolean;
  finalText: string | null;
  error: PromptResultFrame["error"] | null;
  fromSeq: number;
  toSeq: number;
  metrics: PromptMetrics;
  spendUsd: number | null;
}

function promptData(
  runId: string,
  promptId: string,
  startedAt: number,
  fields: PromptDataFields,
): Record<string, unknown> {
  return {
    runId,
    promptId,
    agentInvoked: fields.agentInvoked,
    status: fields.status,
    sessionSettled: fields.sessionSettled,
    finalText: fields.finalText,
    error: fields.error,
    fromSeq: fields.fromSeq,
    toSeq: fields.toSeq,
    durationMs: Date.now() - startedAt,
    malformedFrames: fields.metrics.malformedFrames,
    unusedAnswers: fields.metrics.unusedAnswers,
    spendUsd: fields.spendUsd,
  };
}

async function recordSpendAndCap(
  root: string,
  state: RunState,
  socket: string,
  result: PromptResultFrame | null,
): Promise<number | null> {
  const statsResponse = await hostRequest(socket, {
    op: "rpc",
    command: { type: "get_session_stats" },
    timeoutMs: 5000,
  });
  let spendUsd: number | null = null;
  if (statsResponse.ok) {
    const frame = asObject(statsResponse.data);
    const statsData =
      frame !== null && frame.success === true ? asObject(frame.data) : null;
    if (
      statsData !== null &&
      typeof statsData.cost === "number" &&
      Number.isFinite(statsData.cost)
    ) {
      spendUsd = statsData.cost;
    }
  }
  await recordEvent(root, state, { type: "spend", spendUsd });
  if (isCostCap(result)) {
    await recordEvent(root, state, {
      type: "cap_hit",
      cap: "cost",
      spendUsd,
    });
  }
  return spendUsd;
}

async function recordPromptCommand(
  root: string,
  state: RunState,
  fields: {
    promptId: string;
    status: string | null;
    sessionSettled: boolean;
    exitCode: number;
    timedOut?: boolean;
  },
): Promise<void> {
  await recordEvent(root, state, {
    type: "command",
    command: "prompt",
    promptId: fields.promptId,
    status: fields.status,
    sessionSettled: fields.sessionSettled,
    exitCode: fields.exitCode,
    ...(fields.timedOut === true ? { timedOut: true } : {}),
  });
}

function lastEventSeq(events: OmpEvent[], min: number): number {
  let max = min;
  for (const event of events) {
    if (typeof event.seq === "number" && event.seq > max) {
      max = event.seq;
    }
  }
  return max;
}

function findResponseFrameSeq(
  events: OmpEvent[],
  fromSeq: number,
  promptId: string,
): number | null {
  for (const event of events) {
    if (
      typeof event.seq !== "number" ||
      event.seq <= fromSeq ||
      event.type !== "rpc_out"
    ) {
      continue;
    }
    const frame = asObject(event.frame);
    if (frame !== null && frame.type === "response" && frame.id === promptId) {
      return event.seq;
    }
  }
  return null;
}

function findPromptResult(
  events: OmpEvent[],
  fromSeq: number,
  promptId: string,
): { seq: number; result: PromptResultFrame } | null {
  let found: { seq: number; result: PromptResultFrame } | null = null;
  for (const event of events) {
    if (
      typeof event.seq !== "number" ||
      event.seq <= fromSeq ||
      event.type !== "rpc_out"
    ) {
      continue;
    }
    const frame = asObject(event.frame);
    if (
      frame !== null &&
      frame.type === "prompt_result" &&
      frame.id === promptId
    ) {
      found = {
        seq: event.seq,
        result: toPromptResultFrame(frame, promptId),
      };
    }
  }
  return found;
}

function findCommandSeq(events: OmpEvent[], promptId: string): number | null {
  for (const event of events) {
    if (event.type !== "rpc_in" || typeof event.seq !== "number") {
      continue;
    }
    const command = asObject(event.command);
    if (command !== null && command.id === promptId) {
      return event.seq;
    }
  }
  return null;
}

/** Adds `evidenceTruncated` to the data when `events` hold the marker; true if so. */
function reportTruncation(data: Record<string, unknown>, events: OmpEvent[]): boolean {
  const truncation = findTruncation(events);
  if (truncation !== null) {
    data.evidenceTruncated = truncation;
  }
  return truncation !== null;
}

function findPromptCommandStartMs(
  events: OmpEvent[],
  promptId: string,
): number | null {
  for (const event of events) {
    if (event.type !== "rpc_in") {
      continue;
    }
    const command = asObject(event.command);
    if (command !== null && command.id === promptId) {
      const parsed = Date.parse(event.at);
      return Number.isNaN(parsed) ? null : parsed;
    }
  }
  return null;
}

function findOmpExit(
  events: OmpEvent[],
): { code: number | null; signal: string | null } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "omp_exit") {
      continue;
    }
    return {
      code: typeof event.code === "number" ? event.code : null,
      signal: typeof event.signal === "string" ? event.signal : null,
    };
  }
  return null;
}

function lastRpcFrameType(events: OmpEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "rpc_out") {
      continue;
    }
    const frame = asObject(event.frame);
    if (frame !== null && typeof frame.type === "string") {
      return frame.type;
    }
  }
  return null;
}

type WaitOutcome =
  | { kind: "frame"; seq: number; frame: Record<string, unknown> }
  | { kind: "timed_out" };

async function waitForFrame(
  socket: string,
  runId: string,
  match: { type: string; id?: string },
  afterSeq: number,
  timeoutMs: number,
): Promise<WaitOutcome> {
  const response = await hostRequest(socket, {
    op: "waitFrame",
    match,
    afterSeq,
    timeoutMs,
  });
  if (!response.ok) {
    throw new VerifyError(response.code, response.message, response.fix, response.context);
  }
  const data = asObject(response.data);
  if (data === null) {
    throw new VerifyError(
      "precondition",
      "Run host returned an invalid waitFrame response",
      `omp-verify evidence --run ${runId}`,
    );
  }
  if (data.timedOut === true) {
    return { kind: "timed_out" };
  }
  const frame = asObject(data.frame);
  if (typeof data.seq !== "number" || frame === null) {
    throw new VerifyError(
      "precondition",
      "Run host returned an invalid waitFrame response",
      `omp-verify evidence --run ${runId}`,
    );
  }
  return { kind: "frame", seq: data.seq, frame };
}

register({
  path: ["omp", "prompt"],
  summary:
    "Send one prompt and wait until its prompt_result is followed by session_settled, or the response reports agentInvoked: false for a local command. malformedFrames counts stored events, so on a truncated log it is a lower bound.",
  acceptsPositionals: true,
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to prompt",
      required: true,
    },
    {
      name: "--timeout",
      type: "number",
      default: 300,
      description:
        "Seconds from writing the prompt until prompt_result and session_settled finish; on expiry send abort",
    },
    {
      name: "--answers",
      type: "string",
      default: null,
      description:
        'Path to a JSON array of {method, match?: {title?, message?}, answer} entries, e.g. [{"method":"confirm","answer":{"confirmed":true}}]; first unused match answers a dialog, unmatched dialogs cancel and fail closed',
    },
  ],
  examples: [
    'omp-verify omp prompt --run ov-20260101T000000-abcdef -- "summarize the errors"',
    'omp-verify omp prompt --run ov-20260101T000000-abcdef --timeout 120 --answers answers.json -- "fix the failing tests"',
  ],
  async run(args, ctx) {
    const runId =
      typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp prompt requires --run <id>",
        "omp-verify omp prompt --help",
      );
    }
    if (args.positionals.length > 1) {
      throw new VerifyError(
        "usage",
        "omp prompt accepts one text argument after -- or as the one positional",
        "omp-verify omp prompt --help",
      );
    }
    const text = args.positionals[0];
    if (text === undefined) {
      throw new VerifyError(
        "usage",
        "omp prompt requires prompt text after -- or as the one positional",
        "omp-verify omp prompt --help",
      );
    }
    const timeoutSec =
      typeof args.options["--timeout"] === "number" ? args.options["--timeout"] : 300;
    const answersPath =
      typeof args.options["--answers"] === "string" ? args.options["--answers"] : null;
    const answers = answersPath === null ? [] : loadAnswers(answersPath);
    const root = runRoot(ctx.env);
    const state = loadOmpRun(root, runId, ["rpc"]);
    const socket = state.omp?.socket ?? null;
    if (socket === null) {
      throw new VerifyError(
        "precondition",
        `Run ${runId} has no omp host socket recorded`,
        `omp-verify evidence --run ${runId}`,
      );
    }
    const setAnswersResponse = await hostRequest(socket, {
      op: "setAnswers",
      entries: answers,
    });
    if (!setAnswersResponse.ok) {
      throw new VerifyError(
        setAnswersResponse.code,
        setAnswersResponse.message,
        setAnswersResponse.fix,
        setAnswersResponse.context,
      );
    }

    const promptId = `prompt_${randomBytes(4).toString("hex")}`;
    const startedAt = Date.now();
    let deadline = startedAt + timeoutSec * 1000;
    let commandSeq: number | null = null;
    let promptResultSeq: number | null = null;
    let settledSeq: number | null = null;
    let settleState: SettleState | null = null;
    let timeoutHit = false;
    let waitedFor: "prompt_result" | "session_settled" = "prompt_result";

    try {
      const rpcResponse = await hostRequest(socket, {
        op: "rpc",
        command: { id: promptId, type: "prompt", message: text },
        timeoutMs: remainingMs(deadline),
      });
      if (!rpcResponse.ok) {
        const rpcErrorContext = asObject(rpcResponse.context);
        if (
          rpcResponse.code === "check_failed" &&
          rpcErrorContext?.responseTimeout === true
        ) {
          const events = readEvents(state.evidenceDir);
          commandSeq = findCommandSeq(events, promptId);
          if (commandSeq === null) {
            throw new VerifyError(
              rpcResponse.code,
              rpcResponse.message,
              rpcResponse.fix,
              rpcResponse.context,
            );
          }
          timeoutHit = true;
          waitedFor = "prompt_result";
        } else {
          throw new VerifyError(
            rpcResponse.code,
            rpcResponse.message,
            rpcResponse.fix,
            rpcResponse.context,
          );
        }
      } else {
        const responseFrame = asObject(rpcResponse.data);
        if (responseFrame === null || typeof responseFrame.commandSeq !== "number") {
          throw new VerifyError(
            "precondition",
            "Run host rpc response is missing commandSeq",
            `omp-verify evidence --run ${runId}`,
          );
        }
        commandSeq = responseFrame.commandSeq;
        const commandStartMs = findPromptCommandStartMs(
          readEvents(state.evidenceDir),
          promptId,
        );
        if (commandStartMs !== null) {
          deadline = commandStartMs + timeoutSec * 1000;
        }
        settleState = settleStep(
          { phase: "awaiting_response" },
          promptId,
          responseFrame,
        );
        if (settleState.phase === "failed") {
          if (settleState.reason === "response_error") {
            throw new VerifyError(
              "precondition",
              settleState.detail,
              `omp-verify doctor --run ${runId}`,
            );
          }
          throw new VerifyError(
            "check_failed",
            settleState.detail,
            `omp-verify evidence --run ${runId}`,
          );
        }
        while (!timeoutHit && settleState.phase !== "done") {
          if (settleState.phase === "failed") {
            throw new VerifyError(
              "check_failed",
              settleState.detail,
              `omp-verify evidence --run ${runId}`,
            );
          }
          if (settleState.phase === "awaiting_result") {
            const outcome = await waitForFrame(
              socket,
              runId,
              { type: "prompt_result", id: promptId },
              commandSeq,
              remainingMs(deadline),
            );
            if (outcome.kind === "timed_out") {
              timeoutHit = true;
              waitedFor = "prompt_result";
              break;
            }
            promptResultSeq = outcome.seq;
            settleState = settleStep(settleState, promptId, outcome.frame);
            continue;
          }
          if (settleState.phase === "awaiting_settled") {
            let after = commandSeq;
            let settled: { seq: number; frame: Record<string, unknown> } | null = null;
            while (!timeoutHit && settled === null) {
              const outcome = await waitForFrame(
                socket,
                runId,
                { type: "session_settled" },
                after,
                remainingMs(deadline),
              );
              if (outcome.kind === "timed_out") {
                timeoutHit = true;
                waitedFor = "session_settled";
                break;
              }
              if (promptResultSeq !== null && outcome.seq <= promptResultSeq) {
                after = outcome.seq;
                continue;
              }
              settled = { seq: outcome.seq, frame: outcome.frame };
            }
            if (settled !== null) {
              settledSeq = settled.seq;
              settleState = settleStep(settleState, promptId, settled.frame);
            }
            continue;
          }
          throw new VerifyError(
            "precondition",
            "Invalid settle state while waiting for prompt",
            `omp-verify evidence --run ${runId}`,
          );
        }
      }
    } catch (error) {
      const events = readEvents(state.evidenceDir);
      const exit = findOmpExit(events);
      const seq = commandSeq ?? findCommandSeq(events, promptId);
      if (exit !== null && seq !== null) {
        const toSeq = lastEventSeq(events, seq);
        const found = findPromptResult(events, seq, promptId);
        const result = found === null ? null : found.result;
        const spendUsd =
          result === null ? null : await recordSpendAndCap(root, state, socket, result);
        const metrics = readPromptMetrics(events, seq, toSeq, answers);
        const finalText =
          found === null ? null : extractFinalText(events, seq, found.seq);
        const data = promptData(runId, promptId, startedAt, {
          agentInvoked: result === null ? true : result.agentInvoked,
          status: result === null ? null : result.status,
          sessionSettled: false,
          finalText,
          error: result?.error ?? null,
          fromSeq: seq,
          toSeq,
          metrics,
          spendUsd,
        });
        await recordPromptCommand(root, state, {
          promptId,
          status: result === null ? null : result.status,
          sessionSettled: false,
          exitCode: 1,
        });
        const eventsAfter = readEvents(state.evidenceDir);
        const truncated = reportTruncation(data, eventsAfter);
        if (isCostCap(result)) {
          const maxCostUsd = state.omp?.caps?.maxCostUsd ?? DEFAULT_MAX_COST_USD;
          throw costCapError(maxCostUsd, data);
        }
        if (hasTimeCapHit(eventsAfter)) {
          const maxTimeSec = state.omp?.caps?.maxTimeSec ?? DEFAULT_MAX_TIME_SEC;
          throw timeCapError(maxTimeSec, data);
        }
        const lastFrame = lastRpcFrameType(events);
        const exitCode = exit.code === null ? "null" : String(exit.code);
        const signal = exit.signal === null ? "" : ` (signal ${exit.signal})`;
        throw new VerifyError(
          "check_failed",
          `omp exited with code ${exitCode}${signal} before the prompt finished; last ${truncated ? "stored " : ""}frame: ${lastFrame ?? "none"}`,
          `omp-verify evidence --run ${runId}`,
          data,
        );
      }
      throw error;
    }

    if (timeoutHit) {
      if (commandSeq === null) {
        throw new VerifyError(
          "precondition",
          "Run host rpc outcome missing prompt command sequence",
          `omp-verify evidence --run ${runId}`,
        );
      }
      const events = readEvents(state.evidenceDir);
      const toSeq = lastEventSeq(events, commandSeq);
      const metrics = readPromptMetrics(events, commandSeq, toSeq, answers);
      const result =
        settleState !== null && settleState.phase === "awaiting_settled"
          ? settleState.result
          : null;
      const spendUsd =
        result === null ? null : await recordSpendAndCap(root, state, socket, result);
      const status = result === null ? null : result.status;
      const agentInvoked = result === null ? true : result.agentInvoked;
      const finalText =
        result === null || promptResultSeq === null
          ? null
          : extractFinalText(events, commandSeq, promptResultSeq);
      const data = promptData(runId, promptId, startedAt, {
        agentInvoked,
        status,
        sessionSettled: false,
        finalText,
        error: result?.error ?? null,
        fromSeq: commandSeq,
        toSeq,
        metrics,
        spendUsd,
      });
      try {
        await hostRequest(socket, {
          op: "rpc",
          command: { type: "abort" },
          timeoutMs: 5000,
        });
      } catch {
        // The run may already be gone; timeout reporting still proceeds.
      }
      await recordEvent(root, state, {
        type: "prompt_timeout",
        promptId,
        waitedFor,
      });
      await recordPromptCommand(root, state, {
        promptId,
        status,
        sessionSettled: false,
        exitCode: 1,
        timedOut: true,
      });
      // Read after the abort, so the data reports a cut made at any point before it.
      const eventsAfterAbort = readEvents(state.evidenceDir);
      reportTruncation(data, eventsAfterAbort);
      const uiError = unansweredUiError(metrics, data);
      if (uiError !== null) {
        throw uiError;
      }
      if (isCostCap(result)) {
        const maxCostUsd = state.omp?.caps?.maxCostUsd ?? DEFAULT_MAX_COST_USD;
        throw costCapError(maxCostUsd, data);
      }
      if (hasTimeCapHit(eventsAfterAbort)) {
        const maxTimeSec = state.omp?.caps?.maxTimeSec ?? DEFAULT_MAX_TIME_SEC;
        throw timeCapError(maxTimeSec, data);
      }
      throw new VerifyError(
        "check_failed",
        `Timed out after ${timeoutSec}s waiting for ${waitedFor}`,
        `raise --timeout or omp-verify omp stop --run ${runId}`,
        data,
      );
    }

    if (commandSeq === null || settleState === null || settleState.phase !== "done") {
      throw new VerifyError(
        "precondition",
        "Prompt ended without a settle outcome",
        `omp-verify evidence --run ${runId}`,
      );
    }

    const result = settleState.result;
    const status = result === null ? null : result.status;
    const sessionSettled = true;
    const spendUsd = await recordSpendAndCap(root, state, socket, result);
    const events = readEvents(state.evidenceDir);
    const toSeq =
      settledSeq ?? findResponseFrameSeq(events, commandSeq, promptId) ?? commandSeq;
    const finalText =
      result === null
        ? null
        : extractFinalText(events, commandSeq, promptResultSeq ?? toSeq);
    const metrics = readPromptMetrics(events, commandSeq, toSeq, answers);
    const data = promptData(runId, promptId, startedAt, {
      agentInvoked: settleState.agentInvoked,
      status,
      sessionSettled,
      finalText,
      error: result?.error ?? null,
      fromSeq: commandSeq,
      toSeq,
      metrics,
      spendUsd,
    });
    const succeeded =
      metrics.unanswered.length === 0 &&
      (result === null ? settleState.agentInvoked === false : status === "completed");
    const exitCode = succeeded ? 0 : 1;
    await recordPromptCommand(root, state, {
      promptId,
      status,
      sessionSettled,
      exitCode,
    });
    // Read after the record, so the data reports a cut made while it was awaited.
    reportTruncation(data, readEvents(state.evidenceDir));
    const uiError = unansweredUiError(metrics, data);
    if (uiError !== null) {
      throw uiError;
    }
    if (isCostCap(result)) {
      const maxCostUsd = state.omp?.caps?.maxCostUsd ?? DEFAULT_MAX_COST_USD;
      throw costCapError(maxCostUsd, data);
    }
    if (result !== null && status !== "completed") {
      const detail = result.error?.message;
      const message =
        detail === undefined || detail.length === 0
          ? `Prompt ended with status ${status}`
          : `Prompt ended with status ${status}: ${detail}`;
      throw new VerifyError(
        "check_failed",
        message,
        `omp-verify evidence --run ${runId}`,
        data,
      );
    }
    return data;
  },
});
