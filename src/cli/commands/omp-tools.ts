import { VerifyError } from "../../core/errors.ts";
import { findTruncation, type OmpEvent } from "../../core/omp-summary.ts";
import { runRoot } from "../../core/run-store.ts";
import {
  checkToolExpectations,
  collectToolCalls,
  type ToolExpectation,
} from "../../core/tool-calls.ts";
import {
  loadOmpRun,
  readEvents,
  recordDecision,
} from "../../drivers/omp/record.ts";
import { register } from "../registry.ts";

type CalledExpectation = Extract<ToolExpectation, { kind: "called" }>;

function parseExpectationArgs(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VerifyError(
      "usage",
      `--expect-args requires a JSON object, got: ${raw}`,
      "omp-verify omp tools --help",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new VerifyError(
      "usage",
      `--expect-args requires a JSON object, got: ${raw}`,
      "omp-verify omp tools --help",
    );
  }
  return parsed as Record<string, unknown>;
}

function expectationsFromSequence(
  sequence: { name: string; value: unknown }[],
): ToolExpectation[] {
  const expectations: ToolExpectation[] = [];
  let lastCalled: CalledExpectation | null = null;
  let lastCalledHasArgs = false;
  for (const entry of sequence) {
    if (entry.name === "--expect-called") {
      const toolName =
        typeof entry.value === "string" ? entry.value : String(entry.value);
      const expectation: CalledExpectation = { kind: "called", name: toolName };
      expectations.push(expectation);
      lastCalled = expectation;
      lastCalledHasArgs = false;
    } else if (entry.name === "--expect-args") {
      const raw =
        typeof entry.value === "string" ? entry.value : String(entry.value);
      if (lastCalled === null || lastCalledHasArgs) {
        throw new VerifyError(
          "usage",
          `--expect-args must follow an --expect-called without an existing --expect-args, got: ${raw}`,
          "omp-verify omp tools --help",
        );
      }
      lastCalled.args = parseExpectationArgs(raw);
      lastCalledHasArgs = true;
    } else if (entry.name === "--expect-no-error") {
      expectations.push({ kind: "no_error" });
    }
  }
  return expectations;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function promptIdsPresent(events: OmpEvent[]): string[] {
  const ids: string[] = [];
  for (const event of events) {
    if (event.type !== "rpc_in") {
      continue;
    }
    const command = asRecord(event.command);
    if (
      command === null ||
      command.type !== "prompt" ||
      typeof command.id !== "string" ||
      ids.includes(command.id)
    ) {
      continue;
    }
    ids.push(command.id);
  }
  return ids;
}

register({
  path: ["omp", "tools"],
  summary:
    'List the tool calls a driven omp made from the evidence log: toolCallId, name, input, result, isError, startedAt, endedAt, seq, promptId, subagentId, complete, via. via is "bash" when the call was a bash tool-command dispatch, absent otherwise. Expectation assertion names: tools: called <name>, tools: called <name> with <json>, tools: no error.',
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description:
        "Run id whose evidence log to read (works for a running or stopped run; reads the log, never the host)",
      required: true,
    },
    {
      name: "--prompt",
      type: "string",
      default: null,
      description:
        "Keep only calls attributed to this prompt id (the last prompt command before the call's start frame)",
    },
    {
      name: "--subagent",
      type: "string",
      default: null,
      description:
        "Keep only calls made inside this subagent id (cannot be combined with --all)",
    },
    {
      name: "--all",
      type: "boolean",
      default: false,
      description:
        "List calls from the main session and every subagent (default lists main-session calls only)",
    },
    {
      name: "--expect-called",
      type: "string[]",
      default: [],
      description:
        "Expect a call to this tool name (repeatable); MCP and other host tools run as bash, so an MCP tool name only matches inside bash input",
    },
    {
      name: "--expect-args",
      type: "string[]",
      default: [],
      description:
        "JSON object that the immediately preceding --expect-called call's input must contain, comparing each key's value deeply (repeatable)",
    },
    {
      name: "--expect-no-error",
      type: "boolean",
      default: false,
      description: "Expect no listed call to have isError true; fails on a truncated log",
    },
  ],
  examples: [
    "omp-verify omp tools --run ov-20260101T000000-abcdef",
    "omp-verify omp tools --run ov-20260101T000000-abcdef --all",
    'omp-verify omp tools --run ov-20260101T000000-abcdef --expect-called bash --expect-args \'{"command":"ls"}\'',
  ],
  async run(args, ctx) {
    const runId =
      typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp tools requires --run <id>",
        "omp-verify omp tools --help",
      );
    }
    const expectations = expectationsFromSequence(args.sequence);
    const prompt =
      typeof args.options["--prompt"] === "string" ? args.options["--prompt"] : null;
    const subagent =
      typeof args.options["--subagent"] === "string"
        ? args.options["--subagent"]
        : null;
    const all = args.options["--all"] === true;
    if (subagent !== null && all) {
      throw new VerifyError(
        "usage",
        "--subagent and --all cannot be used together",
        "omp-verify omp tools --help",
      );
    }
    const root = runRoot(ctx.env);
    const state = loadOmpRun(root, runId, ["rpc", "tmux"]);
    const events = readEvents(state.evidenceDir);
    const presentPromptIds = promptIdsPresent(events);
    if (prompt !== null && !presentPromptIds.includes(prompt)) {
      throw new VerifyError(
        "usage",
        `Unknown prompt id: ${prompt}; prompt ids present: ${presentPromptIds.length === 0 ? "none" : presentPromptIds.join(", ")}`,
        `omp-verify omp tools --run ${state.runId}`,
      );
    }
    const decide = (events: OmpEvent[]) => {
      const truncation = findTruncation(events);
      let calls = collectToolCalls(events);
      if (!all) {
        calls =
          subagent !== null
            ? calls.filter((call) => call.subagentId === subagent)
            : calls.filter((call) => call.subagentId === null);
      }
      if (prompt !== null) {
        calls = calls.filter((call) => call.promptId === prompt);
      }
      return {
        calls,
        assertions: checkToolExpectations(calls, expectations, truncation),
        evidence: truncation === null ? {} : { evidenceTruncated: truncation },
      };
    };
    const {
      calls,
      assertions: results,
      evidence,
    } = await recordDecision(root, state, events, decide);
    if (expectations.length === 0) {
      return { runId: state.runId, calls, ...evidence };
    }
    const assertions = results.map((result) => ({
      name: result.name,
      passed: result.passed,
    }));
    const firstFailedIndex = results.findIndex((result) => !result.passed);
    if (firstFailedIndex !== -1) {
      const failed = results[firstFailedIndex];
      throw new VerifyError(
        "check_failed",
        `Expectation failed: ${failed.name}: ${failed.detail}`,
        `omp-verify evidence --run ${state.runId}`,
        { runId: state.runId, calls, assertions, ...evidence },
      );
    }
    return { runId: state.runId, calls, assertions, ...evidence };
  },
});
