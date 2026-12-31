// Writes a stopped rpc run whose events.jsonl is in the earlier format: every
// message_update repeats the whole message so far. The log is written line by
// line, so its size is not bounded by memory.
//
// Usage: OMP_VERIFY_HOME=<run root> node --import tsx tests/generate-event-log.ts --bytes <n>

import { randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { newRunId } from "../src/core/run-id.ts";
import { createRun, runRoot, updateRunState } from "../src/core/run-store.ts";

const EXIT_CODE = 7;
const MAIN_UPDATES = 64;
const SUBAGENT_UPDATES = 16;
// Multi-byte text, so reads split characters at arbitrary offsets.
const DELTA = "streamed text é€😀 ".repeat(24);

const { values } = parseArgs({ options: { bytes: { type: "string" } } });
const targetBytes = Number(values.bytes);
if (!Number.isSafeInteger(targetBytes) || targetBytes <= 0) {
  throw new Error("--bytes must be a positive integer");
}

const root = runRoot(process.env);
const runId = newRunId(new Date(), () => randomBytes(3).toString("hex"));
const run = createRun(root, "omp", runId);
updateRunState(root, runId, (current) => ({
  ...current,
  omp: {
    lane: "rpc",
    bin: "/nonexistent/omp",
    version: "19.4.0",
    args: [],
    profileName: `omp-verify-${runId}`,
    // Recorded but never created: connecting to it fails like a host that is gone.
    socket: join(root, "runs", runId, "host.sock"),
    extensions: [],
  },
}));

const eventsPath = join(run.evidenceDir, "events.jsonl");
const fd = openSync(eventsPath, "w");
let bytes = 0;
let seq = 0;
let calls = 0;
let subagents = 0;
let snapshots = 0;

function write(type: string, fields: Record<string, unknown>): void {
  seq += 1;
  const line = Buffer.from(
    `${JSON.stringify({ type, at: new Date().toISOString(), seq, ...fields })}\n`,
  );
  for (let written = 0; written < line.length; ) {
    written += writeSync(fd, line, written);
  }
  bytes += line.length;
}

function frame(value: Record<string, unknown>): void {
  write("rpc_out", { frame: value });
}

function subagentEvent(id: string, event: Record<string, unknown>): void {
  frame({ type: "subagent_event", payload: { id, event } });
}

function messageUpdate(text: string): Record<string, unknown> {
  const message = { role: "assistant", content: [{ type: "text", text }] };
  return {
    type: "message_update",
    message,
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: DELTA,
      partial: message,
    },
  };
}

function toolStart(toolCallId: string, toolName: string, args: unknown): Record<string, unknown> {
  return { type: "tool_execution_start", toolCallId, toolName, args };
}

function toolEnd(toolCallId: string, toolName: string): Record<string, unknown> {
  return {
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: { content: [{ type: "text", text: `ran ${toolCallId}` }] },
    isError: false,
  };
}

// One round is one prompt: a main-session call, a task call whose subagent makes
// one call, streamed messages for both, and a state snapshot.
for (let round = 1; round === 1 || bytes < targetBytes; round += 1) {
  const subagentId = `worker-${round}`;
  const readId = `call-read-${round}`;
  const taskId = `call-task-${round}`;
  const bashId = `call-bash-${round}`;
  write("rpc_in", { command: { id: `prompt_${round}`, type: "prompt", message: "go" } });
  frame(toolStart(readId, "read", { path: `src/file-${round}.ts` }));
  frame(toolEnd(readId, "read"));
  frame(toolStart(taskId, "task", { agent: "worker" }));
  const lifecycle = {
    id: subagentId,
    agent: "worker",
    index: round,
    parentToolCallId: taskId,
  };
  frame({ type: "subagent_lifecycle", payload: { ...lifecycle, status: "started" } });
  subagentEvent(subagentId, toolStart(bashId, "bash", { command: "ls" }));
  subagentEvent(subagentId, toolEnd(bashId, "bash"));
  let text = "";
  for (let update = 1; update === 1 || (update <= SUBAGENT_UPDATES && bytes < targetBytes); update += 1) {
    text += DELTA;
    subagentEvent(subagentId, messageUpdate(text));
  }
  frame({ type: "subagent_lifecycle", payload: { ...lifecycle, status: "completed" } });
  frame(toolEnd(taskId, "task"));
  text = "";
  for (let update = 1; update === 1 || (update <= MAIN_UPDATES && bytes < targetBytes); update += 1) {
    text += DELTA;
    frame(messageUpdate(text));
  }
  write("state_snapshot", {
    data: {
      contextUsage: { tokens: 1000 * round, contextWindow: 200000, percent: 1 },
      queuedMessages: { steering: [], followUp: [] },
      isSettled: true,
      isStreaming: false,
      hasPendingAsyncWork: false,
      todoPhases: [],
      model: { provider: "anthropic", id: "claude-haiku-4-5" },
      thinkingLevel: "high",
      sessionId: "sess-generated",
    },
  });
  calls += 3;
  subagents += 1;
  snapshots += 1;
}
write("omp_exit", { code: EXIT_CODE, signal: null });
closeSync(fd);

process.stdout.write(
  `${JSON.stringify({ runId, eventsPath, bytes, calls, subagents, snapshots, exitCode: EXIT_CODE })}\n`,
);
