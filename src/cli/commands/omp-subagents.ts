import { VerifyError } from "../../core/errors.ts";
import { findTruncation, type OmpEvent } from "../../core/omp-summary.ts";
import { runRoot } from "../../core/run-store.ts";
import {
  checkSubagentExpectations,
  collectSubagents,
  parseSubagentExpectation,
  type SubagentExpectation,
} from "../../core/subagent-lifecycle.ts";
import {
  loadOmpRun,
  readEvents,
  recordDecision,
} from "../../drivers/omp/record.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { register } from "../registry.ts";

register({
  path: ["omp", "subagents"],
  summary:
    "List every subagent's lifecycle (spawned, started, completed, aborted, and any other status as sent) from the run evidence; spawned comes from the parent task call's tool_execution_start when logged, else the first lifecycle frame.",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id whose subagents to list",
      required: true,
    },
    {
      name: "--live",
      type: "boolean",
      default: false,
      description:
        "Also send get_subagents through the run host and add its data.subagents as registry; requires a running run",
    },
    {
      name: "--expect",
      type: "string[]",
      default: [],
      description:
        "Expectation <id-or-agent>=<status> (repeatable); matches subagents by id, else by agent, and passes when any matched subagent has that status in its lifecycle",
    },
    {
      name: "--expect-order",
      type: "string[]",
      default: [],
      description:
        "Expectation <a>:<status>,<b>:<status>[,…] (repeatable, at least two pairs); passes when the first lifecycle entry matching each pair appears in strictly increasing seq order",
    },
    {
      name: "--expect-none-running",
      type: "boolean",
      default: false,
      description: "Expect no subagent's last status to be started; fails on a truncated log",
    },
  ],
  examples: [
    "omp-verify omp subagents --run ov-20260101T000000-abcdef",
    "omp-verify omp subagents --run ov-20260101T000000-abcdef --live",
    "omp-verify omp subagents --run ov-20260101T000000-abcdef --expect-order worker:aborted,reviewer:started",
  ],
  async run(args, ctx) {
    const runId =
      typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp subagents requires --run <id>",
        "omp-verify omp subagents --help",
      );
    }
    const expectations: SubagentExpectation[] = [];
    const expectValues = args.options["--expect"];
    if (Array.isArray(expectValues)) {
      for (const value of expectValues) {
        expectations.push(parseSubagentExpectation("--expect", value));
      }
    }
    const orderValues = args.options["--expect-order"];
    if (Array.isArray(orderValues)) {
      for (const value of orderValues) {
        expectations.push(parseSubagentExpectation("--expect-order", value));
      }
    }
    if (args.options["--expect-none-running"] === true) {
      expectations.push(parseSubagentExpectation("--expect-none-running", true));
    }

    const root = runRoot(ctx.env);
    const state = loadOmpRun(root, runId, ["rpc", "tmux"]);
    let events = readEvents(state.evidenceDir);
    const live = args.options["--live"] === true;
    if (live && state.omp?.lane !== "rpc") {
      throw new VerifyError(
        "usage",
        `Run ${runId} is on the tmux lane; --live needs the rpc lane run host`,
        `omp-verify omp subagents --run ${runId}`,
      );
    }
    let registry: unknown = undefined;
    if (live) {
      const socket = state.omp?.socket ?? null;
      const stopped =
        socket === null ||
        events.some((event) => event.type === "omp_exit");
      if (stopped) {
        throw new VerifyError(
          "precondition",
          `Run ${runId} is stopped; --live needs a running run`,
          "drop --live, or launch a new run",
        );
      }
      const response = await hostRequest(socket, {
        op: "rpc",
        command: { type: "get_subagents" },
        timeoutMs: 10000,
      });
      if (!response.ok) {
        const context =
          typeof response.context === "object" &&
          response.context !== null &&
          !Array.isArray(response.context)
            ? (response.context as Record<string, unknown>)
            : null;
        if (
          response.code === "check_failed" &&
          context?.responseTimeout === true
        ) {
          throw new VerifyError(
            "precondition",
            response.message,
            response.fix,
            response.context,
          );
        }
        throw new VerifyError(
          response.code,
          response.message,
          response.fix,
          response.context,
        );
      }
      const frame =
        typeof response.data === "object" &&
        response.data !== null &&
        !Array.isArray(response.data)
          ? (response.data as Record<string, unknown>)
          : null;
      if (frame === null) {
        throw new VerifyError(
          "precondition",
          "Run host returned an invalid get_subagents response",
          `omp-verify evidence --run ${runId}`,
        );
      }
      if (frame.success === false) {
        throw new VerifyError(
          "precondition",
          `get_subagents failed: ${String(frame.error ?? "unknown error")}`,
          `omp-verify doctor --run ${runId}`,
        );
      }
      const frameData =
        typeof frame.data === "object" &&
        frame.data !== null &&
        !Array.isArray(frame.data)
          ? (frame.data as Record<string, unknown>)
          : null;
      registry = frameData?.subagents ?? null;
      // The log can grow, and be cut, while the host answers.
      events = readEvents(state.evidenceDir);
    }
    const decide = (events: OmpEvent[]) => {
      const { subagents, progressFrames } = collectSubagents(events);
      const truncation = findTruncation(events);
      return {
        subagents,
        progressFrames,
        truncation,
        assertions: checkSubagentExpectations(subagents, expectations, truncation),
      };
    };
    const { subagents, progressFrames, truncation, assertions } =
      await recordDecision(root, state, events, decide);
    const data: Record<string, unknown> = {
      runId: state.runId,
      subagents,
      progressFrames,
    };
    if (truncation !== null) {
      data.evidenceTruncated = truncation;
    }
    if (assertions.length > 0) {
      data.assertions = assertions;
    }
    if (live) {
      data.registry = registry;
    }
    const failed = assertions.find((assertion) => !assertion.passed);
    if (failed !== undefined) {
      throw new VerifyError(
        "check_failed",
        `${failed.name} failed: ${failed.detail}`,
        `omp-verify evidence --run ${state.runId}`,
        data,
      );
    }
    return data;
  },
});
