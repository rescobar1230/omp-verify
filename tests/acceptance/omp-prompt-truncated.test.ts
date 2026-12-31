import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { hostRequest, type HostRequest } from "../../src/drivers/omp/host-client.ts";
import {
  BASIC_SCENARIO_PATH,
  killRecorded,
  launchFake,
  makeTempGitRepo,
  ompEnv,
  parseJsonObject,
  spawnCli,
  writeConfig,
} from "../helpers.ts";

type Json = Record<string, unknown>;

const basic = JSON.parse(readFileSync(BASIC_SCENARIO_PATH, "utf8")) as { responses: Json };

/** Holds every log of these tests in full. */
const NO_CUT = 1_000_000;

function scenario(onPrompt: Json[][], extra: Json = {}, responses: Json = {}): Json {
  return {
    ...basic,
    ...extra,
    onPrompt,
    responses: {
      ...basic.responses,
      prompt: { success: true, data: null },
      abort: { success: true, data: null },
      get_session_stats: { success: true, data: { cost: 0.12 } },
      ...responses,
    },
  };
}

/** An event that the host stops storing once the log is at its limit. */
const bulk = { frame: { type: "tool_execution_update", text: "" } };

function agentEnd(text: string): Json {
  return {
    frame: {
      type: "agent_end",
      isTerminal: true,
      messages: [{ role: "assistant", content: [{ type: "text", text }] }],
    },
  };
}

function promptResult(extra: Json = {}): Json {
  return {
    frame: {
      type: "prompt_result",
      id: "{{id}}",
      agentInvoked: true,
      status: "completed",
      sessionSettled: false,
      ...extra,
    },
  };
}

const sessionSettled = { frame: { type: "session_settled" } };

async function launch(t: TestContext, maxLogBytes: number, fake: Json, args: string[] = []) {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = makeTempGitRepo(join(dirname(testEnv.home), "caller"));
  writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { maxLogBytes },
  });
  const launched = await launchFake({ cwd, env: testEnv.env, scenario: fake, args });
  assert.equal(launched.result.code, 0, launched.result.stdout + launched.result.stderr);
  const { runId, runDir, socket } = launched.body.data as {
    runId: string;
    runDir: string;
    socket: string;
  };

  const prompt = async (...options: string[]) => {
    const result = await spawnCli(["omp", "prompt", "--run", runId, ...options, "--", "go"], {
      cwd,
      env: testEnv.env,
    });
    const body = parseJsonObject(result.stdout);
    return {
      code: result.code,
      data: body.data as Json,
      error: body.error as { code: string; message: string; context: Json },
    };
  };
  /** The marker as `omp prompt` should report it, read straight from the log. */
  const cut = () => {
    const marker = readFileSync(join(runDir, "evidence", "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Json)
      .find((event) => event.type === "evidence_truncated");
    assert.ok(marker !== undefined, "the log holds no marker");
    return { seq: marker.seq, maxLogBytes };
  };
  return { prompt, cut, runDir, socket };
}

/** Relays `omp prompt` to the run host, and runs `act` while its command record is awaited. */
async function beforeCommandRecord(
  t: TestContext,
  run: { runDir: string; socket: string },
  act: () => Promise<void> | void,
): Promise<void> {
  const relay = join(run.runDir, "tap.sock");
  const server = createServer((client) => {
    let line = "";
    client.setEncoding("utf8");
    client.on("data", async (chunk: string) => {
      line += chunk;
      if (!line.endsWith("\n")) {
        return;
      }
      const request = JSON.parse(line) as HostRequest;
      if (request.op === "record" && request.event.type === "command") {
        await act();
      }
      client.end(`${JSON.stringify(await hostRequest(run.socket, request))}\n`);
    });
  });
  const listening = once(server, "listening");
  server.listen(relay);
  await listening;
  t.after(() => server.close());
  const statePath = join(run.runDir, "state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { omp: Json };
  state.omp.socket = relay;
  writeFileSync(statePath, JSON.stringify(state));
}

test("Story 6: a prompt on a truncated log succeeds and reports the cut; a complete log has no such key", async (t) => {
  const fake = scenario([[bulk, promptResult(), sessionSettled]]);

  const truncated = await launch(t, 1, fake);
  const cut = await truncated.prompt();
  assert.equal(cut.code, 0, JSON.stringify(cut));
  assert.deepEqual(cut.data.evidenceTruncated, truncated.cut());

  const complete = await launch(t, NO_CUT, fake);
  const whole = await complete.prompt();
  assert.equal(whole.code, 0, JSON.stringify(whole));
  assert.ok(!("evidenceTruncated" in whole.data));
});

test("Story 9: finalText is null when the final message was dropped, not an earlier stored one", async (t) => {
  // The earlier message fits under the limit; the large one after it does not.
  const run = await launch(
    t,
    20000,
    scenario([[agentEnd("earlier"), agentEnd("x".repeat(30000)), promptResult(), sessionSettled]]),
  );

  const prompt = await run.prompt();
  assert.equal(prompt.code, 0, JSON.stringify(prompt));
  assert.ok((run.cut().seq as number) > 0);
  assert.equal(prompt.data.finalText, null);
});

test("Story 9: a cut after prompt_result and before session_settled keeps the final text", async (t) => {
  const run = await launch(
    t,
    20000,
    scenario([
      [agentEnd("final"), promptResult(), agentEnd("x".repeat(30000)), sessionSettled],
    ]),
  );

  const prompt = await run.prompt();
  assert.equal(prompt.code, 0, JSON.stringify(prompt));
  assert.deepEqual(prompt.data.evidenceTruncated, run.cut());
  assert.equal(prompt.data.finalText, "final");
});

test("Story 6: a second prompt after the cut finishes with status, spend and settle state", async (t) => {
  const turn = [agentEnd("answer"), promptResult(), sessionSettled];
  const run = await launch(t, 1, scenario([turn, turn]));

  await run.prompt();
  const second = await run.prompt();
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.data.status, "completed");
  assert.equal(second.data.spendUsd, 0.12);
  assert.equal(second.data.sessionSettled, true);
  assert.equal(second.data.finalText, null);
  assert.deepEqual(second.data.evidenceTruncated, run.cut());
});

/** The same failing prompt on a truncated log and on a complete one. */
async function failBoth(t: TestContext, fake: Json, options: string[], args: string[] = []) {
  const truncated = await launch(t, 1, fake, args);
  const cut = await truncated.prompt(...options);
  const complete = await launch(t, NO_CUT, fake, args);
  const whole = await complete.prompt(...options);

  assert.equal(cut.code, 1, JSON.stringify(cut));
  assert.equal(cut.error.code, whole.error.code);
  assert.deepEqual(cut.error.context.evidenceTruncated, truncated.cut());
  assert.ok(!("evidenceTruncated" in whole.error.context));
  return { cut: cut.error, whole: whole.error };
}

test("Story 9: an omp exit after the cut keeps its code and reason and names the last stored frame", async (t) => {
  const { cut, whole } = await failBoth(t, scenario([[bulk, { exit: 3 }]]), []);
  const reason = "omp exited with code 3 before the prompt finished";
  assert.equal(cut.message, `${reason}; last stored frame: response`);
  assert.equal(whole.message, `${reason}; last frame: tool_execution_update`);
});

test("Story 6: a timeout after the cut keeps its code and reason", async (t) => {
  const { cut, whole } = await failBoth(t, scenario([[bulk]]), ["--timeout", "1"]);
  assert.equal(cut.message, whole.message);
  assert.match(cut.message, /^Timed out after 1s/);
});

test("Story 6: a timeout reports a cut made while the prompt was being aborted", async (t) => {
  const abort = { success: true, data: null, before: [agentEnd("x".repeat(30000))] };
  const run = await launch(t, 20000, scenario([[]], {}, { abort }));

  const prompt = await run.prompt("--timeout", "1");
  assert.equal(prompt.code, 1, JSON.stringify(prompt));
  assert.deepEqual(prompt.error.context.evidenceTruncated, run.cut());
});

test("Story 6: a cost cap after the cut keeps its code and reason", async (t) => {
  const capped = promptResult({
    status: "error",
    error: { message: "spend limit reached", code: "cost_cap", retryable: false },
  });
  const { cut, whole } = await failBoth(t, scenario([[bulk, capped, sessionSettled]]), []);
  assert.equal(cut.message, whole.message);
  assert.equal(cut.context.cap, "cost");
});

test("Story 6: a time cap after the cut keeps its code and reason", { timeout: 25000 }, async (t) => {
  const fake = scenario([[bulk]], { maxTimeBehaviour: "exit" });
  const { cut, whole } = await failBoth(t, fake, [], ["--max-time", "3"]);
  assert.equal(cut.message, whole.message);
  assert.equal(cut.context.cap, "time");
});

test("Story 6: a successful prompt reports a cut made while its spend was read", async (t) => {
  const stats = { success: true, data: { cost: 0.12 }, before: [agentEnd("x".repeat(30000))] };
  const run = await launch(
    t,
    20000,
    scenario([[agentEnd("final"), promptResult(), sessionSettled]], {}, { get_session_stats: stats }),
  );

  const prompt = await run.prompt();
  assert.equal(prompt.code, 0, JSON.stringify(prompt));
  assert.deepEqual(prompt.data.evidenceTruncated, run.cut());
  assert.equal(prompt.data.finalText, "final");
});

test("Story 6: a successful prompt reports a cut made while its command was recorded", async (t) => {
  const flood = { success: true, data: null, before: [agentEnd("x".repeat(30000))] };
  const run = await launch(
    t,
    20000,
    scenario([[agentEnd("final"), promptResult(), sessionSettled]], {}, { flood }),
  );
  await beforeCommandRecord(t, run, async () => {
    await hostRequest(run.socket, { op: "rpc", command: { type: "flood" } });
  });

  const prompt = await run.prompt();
  assert.equal(prompt.code, 0, JSON.stringify(prompt));
  assert.deepEqual(prompt.data.evidenceTruncated, run.cut());
  assert.equal(prompt.data.finalText, "final");
});

test("Story 6: a time cap logged just after an omp exit is still reported", async (t) => {
  const run = await launch(t, NO_CUT, scenario([[{ exit: 3 }]]));
  await beforeCommandRecord(t, run, () => {
    const capHit = { type: "cap_hit", cap: "time", by: "omp", at: new Date().toISOString(), seq: 1000 };
    appendFileSync(join(run.runDir, "evidence", "events.jsonl"), `${JSON.stringify(capHit)}\n`);
  });

  const prompt = await run.prompt();
  assert.equal(prompt.code, 1, JSON.stringify(prompt));
  assert.equal(prompt.error.context.cap, "time", prompt.error.message);
});

test("Story 9: omp prompt help says malformedFrames is a lower bound on a truncated log", async () => {
  const result = await spawnCli(["omp", "prompt", "--help"], { cwd: process.cwd(), env: ompEnv().env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /malformedFrames counts stored events, so on a truncated log it is a lower bound/,
  );
});
