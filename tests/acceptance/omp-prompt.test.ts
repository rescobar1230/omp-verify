import assert from "node:assert/strict";
import { mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
} from "../helpers.ts";

const PROMPT_SETTLE_SCENARIO = fileURLToPath(
  new URL("../fakes/scenarios/prompt-settle.json", import.meta.url),
);
const SCENARIOS_DIR = fileURLToPath(new URL("../fakes/scenarios/", import.meta.url));

function scenarioPath(name: string): string {
  return join(SCENARIOS_DIR, name);
}

function readRecords(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function promptIdFromEvents(eventsPath: string): string | null {
  let events: Array<Record<string, unknown>>;
  try {
    events = readRecords(eventsPath);
  } catch {
    return null;
  }
  for (const event of events) {
    if (event.type !== "rpc_in") {
      continue;
    }
    const command = event.command as Record<string, unknown> | undefined;
    if (
      command !== undefined &&
      command !== null &&
      command.type === "prompt" &&
      typeof command.id === "string"
    ) {
      return command.id;
    }
  }
  return null;
}

async function waitForPromptInFlight(eventsPath: string): Promise<string> {
  const initial = promptIdFromEvents(eventsPath);
  if (initial !== null) {
    return initial;
  }
  const { promise, resolve } = Promise.withResolvers<string>();
  const watcher = watch(eventsPath, () => {
    const promptId = promptIdFromEvents(eventsPath);
    if (promptId !== null) {
      watcher.close();
      resolve(promptId);
    }
  });
  const afterWatch = promptIdFromEvents(eventsPath);
  if (afterWatch !== null) {
    watcher.close();
    resolve(afterWatch);
  }
  return await promise;
}

test("Story 3: omp prompt returns at once for agentInvoked false local command", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-agent-invoked-false.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "2", "--", "/help"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "omp prompt");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.runId, runId);
  assert.equal(typeof data.promptId, "string");
  assert.equal(data.agentInvoked, false);
  assert.equal(data.status, null);
  assert.equal(data.sessionSettled, true);
  assert.equal(data.finalText, null);
  assert.equal(data.error, null);
  assert.equal(typeof data.fromSeq, "number");
  assert.equal(typeof data.toSeq, "number");
  assert.ok((data.toSeq as number) >= (data.fromSeq as number));
  assert.equal(typeof data.durationMs, "number");
  assert.equal(data.malformedFrames, 0);
  assert.deepEqual(data.unusedAnswers, []);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const commands = summary.commands as Array<Record<string, unknown>>;
  assert.ok(
    commands.some(
      (entry) =>
        entry.command === "prompt" &&
        entry.exitCode === 0 &&
        entry.timedOut === false,
    ),
    `summary commands: ${JSON.stringify(commands)}`,
  );
});

test("Story 3: error and aborted prompt_result statuses exit 1 with data in error.context", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-error-aborted.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const errorPrompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "first"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    errorPrompt.code,
    1,
    `error prompt stdout: ${errorPrompt.stdout}\nerror prompt stderr: ${errorPrompt.stderr}`,
  );
  const errorBody = parseJsonObject(errorPrompt.stdout);
  assert.equal(errorBody.ok, false);
  assert.equal(errorBody.command, "omp prompt");
  const error = errorBody.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("error"), error.message as string);
  assert.ok(
    (error.message as string).includes("provider exploded"),
    error.message as string,
  );
  const errorData = error.context as Record<string, unknown>;
  assert.equal(errorData.runId, runId);
  assert.equal(errorData.status, "error");
  assert.equal(errorData.sessionSettled, true);
  assert.equal(
    (errorData.error as Record<string, unknown>).message,
    "provider exploded",
  );
  assert.equal(typeof errorData.fromSeq, "number");
  assert.equal(typeof errorData.toSeq, "number");
  assert.equal(typeof errorData.durationMs, "number");
  assert.equal(typeof errorData.malformedFrames, "number");
  assert.ok(Array.isArray(errorData.unusedAnswers));

  const abortedPrompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "second"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    abortedPrompt.code,
    1,
    `aborted prompt stdout: ${abortedPrompt.stdout}\naborted prompt stderr: ${abortedPrompt.stderr}`,
  );
  const abortedBody = parseJsonObject(abortedPrompt.stdout);
  assert.equal(abortedBody.ok, false);
  const abortedError = abortedBody.error as Record<string, unknown>;
  assert.equal(abortedError.code, "check_failed");
  assert.ok(
    (abortedError.message as string).includes("aborted"),
    abortedError.message as string,
  );
  const abortedData = abortedError.context as Record<string, unknown>;
  assert.equal(abortedData.status, "aborted");
  assert.equal(abortedData.sessionSettled, true);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const commands = (summary.commands as Array<Record<string, unknown>>).filter(
    (entry) => entry.command === "prompt",
  );
  assert.equal(commands.length, 2, JSON.stringify(commands));
  assert.ok(
    commands.every((entry) => entry.exitCode === 1),
    JSON.stringify(commands),
  );
});

test("Story 3: prompt response success false exits 2 precondition naming omp error", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-response-failure.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const runId = (launch.body.data as Record<string, unknown>).runId as string;

  const prompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    prompt.code,
    2,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp prompt");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok(
    (error.message as string).includes("model unavailable"),
    error.message as string,
  );
  assert.equal(error.fix, `omp-verify doctor --run ${runId}`);
});

test("Story 3: scripted UI answer reaches fake and unused answers are reported", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-ui-answers.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const answersPath = join(cwd, "answers.json");
  const answerEntries = [
    {
      method: "confirm",
      match: { title: "Proceed" },
      answer: { confirmed: true },
    },
    { method: "input", answer: { value: "unused" } },
  ];
  writeFileSync(answersPath, JSON.stringify(answerEntries));

  const prompt = await spawnCli(
    [
      "omp",
      "prompt",
      "--run",
      runId,
      "--timeout",
      "2",
      "--answers",
      answersPath,
      "--",
      "go",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  assert.equal(data.status, "completed");
  assert.equal(data.sessionSettled, true);
  assert.deepEqual(data.unusedAnswers, [answerEntries[1]]);

  const sentCommands = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>);
  const confirmResponse = sentCommands.find(
    (command) =>
      command.type === "extension_ui_response" && command.id === "ui-confirm",
  );
  assert.ok(
    confirmResponse,
    `no extension_ui_response for confirm: ${JSON.stringify(sentCommands)}`,
  );
  assert.equal(confirmResponse.confirmed, true);
  assert.equal(
    sentCommands.some(
      (command) =>
        command.type === "extension_ui_response" && command.id === "ui-notify",
    ),
    false,
  );

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const answerEvent = events.find((event) => event.type === "ui_answer");
  assert.ok(answerEvent, JSON.stringify(events.map((event) => event.type)));
  assert.equal(answerEvent.requestId, "ui-confirm");
  assert.equal(answerEvent.entryIndex, 0);
  assert.ok(
    events.some((event) => event.type === "ui_presentation"),
    JSON.stringify(events.map((event) => event.type)),
  );

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});

test("Story 3: unmatched UI dialog fails closed and names method and title", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-ui-unanswered.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "2", "--", "pick"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    1,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("select"), error.message as string);
  assert.ok((error.message as string).includes("Pick one"), error.message as string);
  assert.equal(error.fix, "add an entry for select to the --answers file");
  const data = error.context as Record<string, unknown> | undefined;
  assert.ok(data, "UI failure must carry data in error.context");
  assert.equal(data.sessionSettled, true);
  assert.equal(data.status, "completed");

  const sentCommands = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>);
  const cancelledResponse = sentCommands.find(
    (command) =>
      command.type === "extension_ui_response" && command.id === "ui-select",
  );
  assert.ok(
    cancelledResponse,
    `no cancelled extension_ui_response: ${JSON.stringify(sentCommands)}`,
  );
  assert.equal(cancelledResponse.cancelled, true);

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const unanswered = events.find((event) => event.type === "ui_unanswered");
  assert.ok(unanswered, JSON.stringify(events.map((event) => event.type)));
  const request = unanswered.request as Record<string, unknown>;
  assert.equal(request.method, "select");
  assert.equal(request.title, "Pick one");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const commands = summary.commands as Array<Record<string, unknown>>;
  assert.ok(
    commands.some(
      (entry) => entry.command === "prompt" && entry.exitCode === 1,
    ),
    `summary commands: ${JSON.stringify(commands)}`,
  );
});

test("Story 3: timeout sends abort, records prompt_timeout, and keeps run up", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-timeout.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "1", "--", "wait"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    1,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp prompt");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok(
    (error.message as string).includes("session_settled"),
    error.message as string,
  );
  const data = error.context as Record<string, unknown> | undefined;
  assert.ok(data, "timeout must carry data in error.context");
  assert.equal(data.runId, runId);
  assert.equal(data.sessionSettled, false);
  assert.equal(typeof data.fromSeq, "number");
  assert.equal(typeof data.toSeq, "number");
  assert.ok((data.toSeq as number) >= (data.fromSeq as number));
  assert.equal(typeof data.durationMs, "number");
  assert.ok(
    (data.durationMs as number) >= 900,
    `durationMs ${String(data.durationMs)} must wait the timeout budget`,
  );

  const sentCommands = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>);
  assert.ok(
    sentCommands.some((command) => command.type === "abort"),
    `no abort command recorded: ${JSON.stringify(sentCommands)}`,
  );

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const timeoutEvent = events.find((event) => event.type === "prompt_timeout");
  assert.ok(timeoutEvent, JSON.stringify(events.map((event) => event.type)));
  assert.equal(timeoutEvent.promptId, data.promptId);
  assert.equal(timeoutEvent.waitedFor, "session_settled");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const commands = summary.commands as Array<Record<string, unknown>>;
  assert.ok(
    commands.some(
      (entry) =>
        entry.command === "prompt" &&
        entry.exitCode === 1 &&
        entry.timedOut === true,
    ),
    `summary commands: ${JSON.stringify(commands)}`,
  );
});

test("Story 3: timeout while awaiting prompt_result names prompt_result", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-timeout-result.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "1", "--", "wait"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    1,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok(
    (error.message as string).includes("prompt_result"),
    error.message as string,
  );
  const data = error.context as Record<string, unknown> | undefined;
  assert.ok(data, "timeout must carry data in error.context");
  assert.equal(data.sessionSettled, false);
  assert.equal(typeof data.fromSeq, "number");
  assert.equal(typeof data.toSeq, "number");
  assert.equal(typeof data.durationMs, "number");
  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  const timeoutEvent = events.find((event) => event.type === "prompt_timeout");
  assert.ok(timeoutEvent);
  assert.equal(timeoutEvent.waitedFor, "prompt_result");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});

test("Story 3: early omp exit exits 1 naming exit code and last frame type", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-early-exit.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    prompt.code,
    1,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "omp prompt");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok(
    (error.message as string).includes("code 1"),
    error.message as string,
  );
  assert.ok(
    (error.message as string).includes("agent_start"),
    error.message as string,
  );
  assert.equal(error.fix, `omp-verify evidence --run ${runId}`);
  const data = error.context as Record<string, unknown>;
  assert.equal(data.sessionSettled, false);
  assert.equal(typeof data.fromSeq, "number");
  assert.equal(typeof data.toSeq, "number");
  assert.equal(typeof data.durationMs, "number");

  const events = readRecords(join(runDir, "evidence", "events.jsonl"));
  assert.ok(
    events.some(
      (event) =>
        event.type === "command" &&
        event.command === "prompt" &&
        event.promptId === data.promptId &&
        event.exitCode === 1,
    ),
    JSON.stringify(events.filter((event) => event.type === "command")),
  );
});

test("Story 3: malformed frame does not end wait and malformedFrames counts it", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-malformed.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;

  const prompt = await spawnCli(["omp", "prompt", "--run", runId, "--", "hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const body = parseJsonObject(prompt.stdout);
  const data = body.data as Record<string, unknown>;
  assert.equal(data.status, "completed");
  assert.equal(data.sessionSettled, true);
  assert.equal(data.finalText, "after malformed");
  assert.equal(data.malformedFrames, 1);

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});

test("Story 3: second prompt while one is in flight exits 2 precondition naming prompt id", { timeout: 15000 }, async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: scenarioPath("prompt-in-flight.json"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const eventsPath = join(runDir, "evidence", "events.jsonl");

  const firstPromise = spawnCli(
    ["omp", "prompt", "--run", runId, "--timeout", "5", "--", "first"],
    { cwd, env: testEnv.env },
  );
  const inFlightPromptId = await waitForPromptInFlight(eventsPath);
  const secondPromise = spawnCli(
    ["omp", "prompt", "--run", runId, "--", "second"],
    { cwd, env: testEnv.env },
  );

  const first = await firstPromise;
  assert.equal(
    first.code,
    0,
    `first stdout: ${first.stdout}\nfirst stderr: ${first.stderr}`,
  );
  const second = await secondPromise;
  assert.equal(
    second.code,
    2,
    `second stdout: ${second.stdout}\nsecond stderr: ${second.stderr}`,
  );
  const body = parseJsonObject(second.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok(
    (error.message as string).includes(inFlightPromptId),
    error.message as string,
  );
  assert.equal(
    error.fix,
    `wait for it, or omp-verify omp stop --run ${runId}`,
  );

  const sentPrompts = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>)
    .filter((command) => command.type === "prompt");
  assert.equal(sentPrompts.length, 1, JSON.stringify(sentPrompts));

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});

test("Story 3/15: omp prompt --help documents settle rule, timeout default, and answers format", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "prompt", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.usage, "omp-verify omp prompt [options]");
  const summary = data.summary as string;
  assert.ok(summary.includes("prompt_result"), summary);
  assert.ok(summary.includes("session_settled"), summary);
  assert.equal(summary.includes("\n"), false);

  const options = data.options as Array<Record<string, unknown>>;
  const timeout = options.find((option) => option.name === "--timeout");
  assert.ok(timeout, JSON.stringify(options));
  assert.equal(timeout.default, 300);
  assert.ok(
    (timeout.description as string).includes("settle"),
    timeout.description as string,
  );
  const answers = options.find((option) => option.name === "--answers");
  assert.ok(answers, JSON.stringify(options));
  const answersDescription = answers.description as string;
  assert.ok(answersDescription.includes("{method"), answersDescription);
  assert.ok(answersDescription.includes('"confirmed":true'), answersDescription);

  const examples = data.examples as string[];
  assert.ok(examples.every((example) => example.startsWith("omp-verify omp prompt")));
  assert.ok(
    examples.some((example) => example.includes("--answers")),
    JSON.stringify(examples),
  );
});

test("Story 3/15: omp --help lists the prompt command", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  const data = body.data as Record<string, unknown>;
  const subcommands = data.subcommands as Array<Record<string, unknown>>;
  assert.ok(
    subcommands.some((entry) => entry.name === "prompt"),
    `omp --help subcommands: ${JSON.stringify(subcommands)}`,
  );
});

test("Story 3: omp prompt waits for session_settled after prompt_result and reports agent_end text", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: PROMPT_SETTLE_SCENARIO,
  });
  assert.equal(
    launch.result.code,
    0,
    `launch stdout: ${launch.result.stdout}\nlaunch stderr: ${launch.result.stderr}`,
  );
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;

  const prompt = await spawnCli(
    ["omp", "prompt", "--run", runId, "--", "hi"],
    { cwd, env: testEnv.env },
  );
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const promptBody = parseJsonObject(prompt.stdout);
  assert.equal(promptBody.ok, true);
  assert.equal(promptBody.command, "omp prompt");
  const data = promptBody.data as Record<string, unknown>;
  assert.equal(data.runId, runId);
  assert.equal(typeof data.promptId, "string");
  assert.equal(data.agentInvoked, true);
  assert.equal(data.status, "completed");
  assert.equal(data.sessionSettled, true);
  assert.equal(data.finalText, "hi from fake");
  assert.equal(data.error, null);
  assert.equal(typeof data.fromSeq, "number");
  assert.equal(typeof data.toSeq, "number");
  assert.ok((data.toSeq as number) > (data.fromSeq as number));
  assert.equal(typeof data.durationMs, "number");
  assert.ok(
    (data.durationMs as number) >= 300,
    `durationMs ${String(data.durationMs)} must include the 300 ms settle delay`,
  );

  const sentPrompt = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>)
    .find((command) => command.type === "prompt");
  assert.ok(sentPrompt, `no prompt command recorded: ${readFileSync(launch.recordPath, "utf8")}`);
  assert.equal(sentPrompt.id, data.promptId);
  assert.equal(sentPrompt.message, "hi");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    stop.code,
    0,
    `stop stdout: ${stop.stdout}\nstop stderr: ${stop.stderr}`,
  );
  const summary = JSON.parse(
    readFileSync(join(runDir, "evidence", "summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const commands = summary.commands as Array<Record<string, unknown>>;
  assert.ok(
    commands.some(
      (entry) => entry.command === "prompt" && entry.exitCode === 0,
    ),
    `summary commands: ${JSON.stringify(commands)}`,
  );
});

test("Story 3: omp prompt accepts prompt text as the bare positional", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: PROMPT_SETTLE_SCENARIO,
  });
  assert.equal(
    launch.result.code,
    0,
    `launch stdout: ${launch.result.stdout}\nlaunch stderr: ${launch.result.stderr}`,
  );
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;

  const prompt = await spawnCli(["omp", "prompt", "--run", runId, "hi"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(
    prompt.code,
    0,
    `prompt stdout: ${prompt.stdout}\nprompt stderr: ${prompt.stderr}`,
  );
  const promptBody = parseJsonObject(prompt.stdout);
  assert.equal(promptBody.ok, true);
  assert.equal(promptBody.command, "omp prompt");
  const data = promptBody.data as Record<string, unknown>;
  assert.equal(data.status, "completed");
  assert.equal(data.sessionSettled, true);
  assert.equal(data.finalText, "hi from fake");

  const sentPrompt = readRecords(launch.recordPath)
    .filter((entry) => entry.event === "stdin" && typeof entry.line === "string")
    .map((entry) => JSON.parse(entry.line as string) as Record<string, unknown>)
    .find((command) => command.type === "prompt");
  assert.ok(sentPrompt, `no prompt command recorded: ${readFileSync(launch.recordPath, "utf8")}`);
  assert.equal(sentPrompt.message, "hi");

  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
});
