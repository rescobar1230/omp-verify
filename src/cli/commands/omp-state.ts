import { setTimeout as delay } from "node:timers/promises";
import { VerifyError } from "../../core/errors.ts";
import type { OmpEvent } from "../../core/omp-summary.ts";
import { runRoot, type RunState } from "../../core/run-store.ts";
import {
  checkStateExpectation,
  parseStateExpectation,
  toStateView,
  type StateExpectation,
} from "../../core/session-state.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import {
  loadOmpRun,
  readEvents,
  recordAssertion,
  recordEvent,
} from "../../drivers/omp/record.ts";
import { register } from "../registry.ts";

async function getStateData(
  socket: string,
  runId: string,
  timeoutMs: number,
): Promise<unknown> {
  const response = await hostRequest(socket, {
    op: "rpc",
    command: { type: "get_state" },
    timeoutMs,
  });
  if (!response.ok) {
    throw new VerifyError(response.code, response.message, response.fix, response.context);
  }
  if (
    typeof response.data !== "object" ||
    response.data === null ||
    Array.isArray(response.data)
  ) {
    throw new VerifyError(
      "precondition",
      "Run host returned a malformed get_state response",
      `omp-verify evidence --run ${runId}`,
    );
  }
  const frame = response.data as Record<string, unknown>;
  if (frame.success === false) {
    const message = typeof frame.error === "string" ? frame.error : "get_state failed";
    throw new VerifyError(
      "precondition",
      `omp get_state failed: ${message}`,
      `omp-verify evidence --run ${runId}`,
    );
  }
  return frame.data;
}

function isResponseTimeout(context: unknown): boolean {
  return (
    typeof context === "object" &&
    context !== null &&
    !Array.isArray(context) &&
    (context as Record<string, unknown>).responseTimeout === true
  );
}

function stoppedRunError(runId: string, event: OmpEvent): VerifyError {
  const code = typeof event.code === "number" ? event.code : "null";
  const signal = typeof event.signal === "string" ? ` (signal ${event.signal})` : "";
  return new VerifyError(
    "precondition",
    `omp exited with code ${code}${signal}`,
    `omp-verify omp state --run ${runId} --history`,
  );
}

async function fetchState(
  socket: string,
  state: RunState,
  timeoutMs: number,
): Promise<unknown> {
  try {
    return await getStateData(socket, state.runId, timeoutMs);
  } catch (error) {
    const exitEvent = [...readEvents(state.evidenceDir)]
      .reverse()
      .find((event) => event.type === "omp_exit");
    if (
      exitEvent !== undefined &&
      error instanceof VerifyError &&
      error.code === "precondition"
    ) {
      throw stoppedRunError(state.runId, exitEvent);
    }
    throw error;
  }
}

register({
  path: ["omp", "state"],
  summary:
    "Read session state via get_state and print runId, at, seq, contextUsage {tokens, contextWindow, percent}, queue {steering, followUp, count}, isSettled, isStreaming, hasPendingAsyncWork, todoPhases, model, thinkingLevel, sessionId and raw; each call records a state_snapshot event, and --history prints recorded snapshots.",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to read state from",
      required: true,
    },
    {
      name: "--expect",
      type: "string[]",
      default: [],
      description:
        "Assert <path><op><value> against the snapshot (repeatable); op is one of =, !=, >=, <=, >, <; path is a dotted path into the printed shape with numeric array indices; value is parsed as JSON when valid, else as a string; contextUsage.percent is compared as reported by omp (no rescale)",
    },
    {
      name: "--wait-for",
      type: "string",
      default: null,
      description:
        "Poll get_state every 500 ms until <path><op><value> holds, using the same grammar as --expect",
    },
    {
      name: "--timeout",
      type: "number",
      default: 30,
      description: "Seconds allowed for --wait-for from its first poll",
    },
    {
      name: "--history",
      type: "boolean",
      default: false,
      description:
        "Read all recorded state_snapshot events from events.jsonl without contacting the host; works on a stopped run",
    },
  ],
  examples: [
    "omp-verify omp state --run ov-20260101T000000-abcdef",
    "omp-verify omp state --run ov-20260101T000000-abcdef --expect contextUsage.percent>=0.7",
    "omp-verify omp state --run ov-20260101T000000-abcdef --wait-for contextUsage.percent>=0.7 --timeout 30",
    "omp-verify omp state --run ov-20260101T000000-abcdef --history",
  ],
  async run(args, ctx) {
    const runId = typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp state requires --run <id>",
        "omp-verify omp state --help",
      );
    }
    const rawExpect = args.options["--expect"];
    const expectTexts = Array.isArray(rawExpect)
      ? rawExpect.filter((value): value is string => typeof value === "string")
      : [];
    const rawWaitFor = args.options["--wait-for"];
    const waitForText = typeof rawWaitFor === "string" ? rawWaitFor : null;
    const timeoutSec =
      typeof args.options["--timeout"] === "number" ? args.options["--timeout"] : 30;
    const root = runRoot(ctx.env);
    if (args.options["--history"] === true) {
      if (expectTexts.length > 0 || waitForText !== null) {
        throw new VerifyError(
          "usage",
          "--history cannot be combined with --expect or --wait-for",
          "omp-verify omp state --help",
        );
      }
      const historyState = loadOmpRun(root, runId, ["rpc", "tmux"]);
      const snapshots = readEvents(historyState.evidenceDir)
        .filter((event) => event.type === "state_snapshot")
        .map((event) => ({
          runId: historyState.runId,
          at: event.at,
          seq: typeof event.seq === "number" ? event.seq : null,
          ...toStateView(event.data),
        }));
      return { runId: historyState.runId, snapshots };
    }
    const expectations: StateExpectation[] = expectTexts.map((text) =>
      parseStateExpectation(text),
    );
    const waitFor = waitForText === null ? null : parseStateExpectation(waitForText);
    const state = loadOmpRun(root, runId, ["rpc"]);
    const exitEvent = [...readEvents(state.evidenceDir)]
      .reverse()
      .find((event) => event.type === "omp_exit");
    if (exitEvent !== undefined) {
      throw stoppedRunError(state.runId, exitEvent);
    }
    const socket = state.omp?.socket ?? null;
    if (socket === null) {
      throw new VerifyError(
        "precondition",
        `Run ${runId} has no omp host socket recorded`,
        `omp-verify evidence --run ${runId}`,
      );
    }
    let data: unknown = undefined;
    let hasData = false;
    let at = new Date().toISOString();
    let waitResult: { name: string; passed: boolean; detail: string } | null = null;
    if (waitFor === null) {
      data = await fetchState(socket, state, 10000);
      hasData = true;
      at = new Date().toISOString();
    } else {
      let deadline: number | null = null;
      for (;;) {
        if (deadline === null) {
          deadline = Date.now() + timeoutSec * 1000;
        } else if (Date.now() >= deadline) {
          break;
        }
        const remaining = deadline - Date.now();
        const rpcTimeout = Math.max(1, Math.min(10000, remaining > 0 ? remaining : 1));
        try {
          data = await fetchState(socket, state, rpcTimeout);
          hasData = true;
        } catch (error) {
          if (
            error instanceof VerifyError &&
            error.code === "check_failed" &&
            isResponseTimeout(error.context)
          ) {
            if (Date.now() < deadline) {
              continue;
            }
            break;
          }
          throw error;
        }
        at = new Date().toISOString();
        const result = checkStateExpectation(toStateView(data), waitFor);
        if (result.passed) {
          waitResult = result;
          break;
        }
        if (Date.now() >= deadline) {
          break;
        }
        const pause = Math.min(500, Math.max(0, deadline - Date.now()));
        if (pause > 0) {
          await delay(pause);
        }
      }
      if (waitResult === null) {
        if (!hasData) {
          throw new VerifyError(
            "check_failed",
            `State expectation failed: state: ${waitFor.text} (no snapshot received before the deadline)`,
            `omp-verify omp state --run ${state.runId}`,
            { runId: state.runId },
          );
        }
        waitResult = checkStateExpectation(toStateView(data), waitFor);
      }
    }
    const seq = await recordEvent(root, state, { type: "state_snapshot", data });
    const view = toStateView(data);
    const results = [
      ...(waitResult === null ? [] : [waitResult]),
      ...expectations.map((exp) => checkStateExpectation(view, exp)),
    ];
    for (const result of results) {
      await recordAssertion(root, state, result);
    }
    const output: Record<string, unknown> = { runId: state.runId, at, seq, ...view };
    if (results.length > 0) {
      output.assertions = results;
    }
    const failures = results.filter((result) => !result.passed);
    if (failures.length > 0) {
      const detail = failures
        .map((result) => `${result.name} (actual ${result.detail})`)
        .join("; ");
      throw new VerifyError(
        "check_failed",
        `State expectation failed: ${detail}`,
        `omp-verify omp state --run ${state.runId}`,
        output,
      );
    }
    return output;
  },
});
