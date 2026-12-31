import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { hostRequest } from "../../src/drivers/omp/host-client.ts";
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

const basic = JSON.parse(readFileSync(BASIC_SCENARIO_PATH, "utf8")) as {
  responses: Json;
};

/** The basic scenario with a prompt answered and a spend to report, plus `extra`. */
function scenario(extra: Json = {}, responses: Json = {}): Json {
  return {
    ...basic,
    ...extra,
    responses: {
      ...basic.responses,
      prompt: { success: true, data: null },
      get_session_stats: { success: true, data: { cost: 0.12 } },
      ...responses,
    },
  };
}

const settled = [
  {
    frame: {
      type: "prompt_result",
      id: "{{id}}",
      agentInvoked: true,
      status: "completed",
      sessionSettled: false,
    },
  },
  { frame: { type: "session_settled" } },
];

/** Multi-byte text, so a count in characters differs from a count in bytes. */
const bulkFrames = Array.from({ length: 40 }, (_, index) => ({
  frame: { type: "tool_execution_update", index, text: "é".repeat(500) },
}));

function workspace(t: TestContext, maxLogBytes: unknown, extraEnv?: NodeJS.ProcessEnv) {
  const testEnv = ompEnv(extraEnv);
  t.after(() => killRecorded(testEnv.home));
  const cwd = makeTempGitRepo(join(dirname(testEnv.home), "caller"));
  const configPath = writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    ...(maxLogBytes === undefined ? {} : { launch: { maxLogBytes } }),
  });
  return { testEnv, cwd, configPath };
}

async function launch(
  t: TestContext,
  maxLogBytes: unknown,
  fake: Json,
  options: { args?: string[]; env?: NodeJS.ProcessEnv } = {},
) {
  const { testEnv, cwd } = workspace(t, maxLogBytes, options.env);
  const launched = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: fake,
    ...(options.args === undefined ? {} : { args: options.args }),
  });
  assert.equal(launched.result.code, 0, launched.result.stdout + launched.result.stderr);
  const data = launched.body.data as Json & { runId: string; runDir: string; socket: string };
  const eventsPath = join(data.runDir, "evidence", "events.jsonl");

  const cli = async (...args: string[]) => {
    const result = await spawnCli(args, { cwd, env: testEnv.env });
    const body = parseJsonObject(result.stdout);
    return { code: result.code, body, data: body.data as Json };
  };
  // Parsed straight from the file: the host's own log reader reduces on read.
  const events = () =>
    readFileSync(eventsPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => ({ line, event: JSON.parse(line) as Json & { type: string; seq: number } }));
  return { cwd, data, cli, events, runId: data.runId, socket: data.socket };
}

function frameType(event: Json): unknown {
  return (event.frame as Json | undefined)?.type;
}

test("Story 3: omp launch returns and stores launch.maxLogBytes, 64 MiB when absent", async (t) => {
  for (const [configured, expected] of [
    [undefined, 67108864],
    [5000, 5000],
  ] as const) {
    const { data } = await launch(t, configured, scenario());
    assert.equal(data.maxLogBytes, expected);
    assert.deepEqual(Object.keys(data.caps as Json).sort(), ["maxCostUsd", "maxTimeSec", "source"]);
    const state = JSON.parse(readFileSync(join(data.runDir, "state.json"), "utf8")) as {
      omp: Json;
    };
    assert.equal(state.omp.maxLogBytes, expected);
  }
});

test("Story 4: an invalid launch.maxLogBytes is refused on both lanes before a run exists", async (t) => {
  for (const value of [0, -1, 1.5, "1000", Number.MAX_SAFE_INTEGER + 1]) {
    const { testEnv, cwd, configPath } = workspace(t, value);
    for (const lane of ["rpc", "tmux"]) {
      const launched = await launchFake({
        cwd,
        env: testEnv.env,
        scenario: scenario(),
        args: ["--lane", lane],
      });
      const label = `${JSON.stringify(value)} on ${lane}: ${launched.result.stdout}`;
      const error = launched.body.error as Json;
      assert.equal(error?.code, "usage", label);
      assert.ok(String(error.message).includes(configPath), label);
      assert.ok(String(error.message).includes("launch.maxLogBytes"), label);
      assert.equal(existsSync(join(testEnv.home, "runs")), false, label);
    }
  }
});

test("Story 5 and 6: a prompt that passes the limit leaves one marker and finishes, and so does the next", async (t) => {
  const { cli, events, runId, socket } = await launch(
    t,
    20000,
    scenario({
      onPrompt: [
        [...bulkFrames, ...settled],
        [{ raw: "not json" }, ...bulkFrames.slice(0, 2), ...settled],
      ],
    }),
  );

  for (const text of ["first", "second"]) {
    const prompt = await cli("omp", "prompt", "--run", runId, "--", text);
    assert.equal(prompt.code, 0, JSON.stringify(prompt.body));
    assert.equal(prompt.data.status, "completed");
    assert.equal(prompt.data.spendUsd, 0.12);
  }

  const logged = events();
  const markers = logged.filter(({ event }) => event.type === "evidence_truncated");
  assert.equal(markers.length, 1);
  const at = logged.indexOf(markers[0]!);
  const marker = markers[0]!.event;
  assert.equal(marker.maxLogBytes, 20000);
  const bytesBefore = logged
    .slice(0, at)
    .reduce((sum, { line }) => sum + Buffer.byteLength(line) + 1, 0);
  assert.equal(marker.logBytes, bytesBefore);
  assert.ok(bytesBefore <= 20000);

  const before = logged.slice(0, at + 1).map(({ event }) => event.seq);
  assert.deepEqual(before, before.map((_, index) => index + 1));

  const after = logged.slice(at + 1).map(({ event }) => event);
  const bulkAfter = after.filter(
    (event) =>
      event.type === "malformed_frame" ||
      event.type === "ui_presentation" ||
      frameType(event) === "tool_execution_update",
  );
  assert.deepEqual(bulkAfter, []);
  const count = (predicate: (event: Json) => boolean) => after.filter(predicate).length;
  assert.equal(count((event) => frameType(event) === "prompt_result"), 2);
  assert.equal(count((event) => frameType(event) === "session_settled"), 2);
  assert.equal(count((event) => event.type === "command"), 2);
  assert.equal(count((event) => event.type === "spend"), 2);
  // After the marker: `get_session_stats` of the first prompt, then `prompt` and
  // `get_session_stats` of the second, each sent and answered. The first
  // `prompt` was answered before the cut.
  assert.equal(count((event) => event.type === "rpc_in"), 3);
  assert.equal(count((event) => frameType(event) === "response"), 3);
  // Every dropped event used a number: the first prompt's bulk frames that were
  // neither stored nor replaced by the marker, then the second prompt's three.
  const stored = logged.filter(({ event }) => frameType(event) === "tool_execution_update").length;
  assert.equal(after.at(-1)!.seq - marker.seq - after.length, bulkFrames.length - stored - 1 + 3);

  const recorded = await hostRequest(socket, { op: "record", event: { type: "note" } });
  assert.ok(recorded.ok);
  const note = events().at(-1)!.event;
  assert.equal(note.type, "note");
  assert.deepEqual(recorded.data, { seq: note.seq });
});

test("Story 6: a dialog after the marker is still answered or reported", async (t) => {
  const { cli, cwd, events, runId } = await launch(
    t,
    1,
    scenario({
      onPrompt: [
        [
          ...bulkFrames.slice(0, 1),
          { frame: { type: "extension_ui_request", id: "d1", method: "confirm", title: "ok?" } },
          { awaitUiResponse: "d1" },
          ...settled,
        ],
        [
          { frame: { type: "extension_ui_request", id: "d2", method: "select", title: "ok?" } },
          { awaitUiResponse: "d2" },
          ...settled,
        ],
      ],
    }),
  );
  const answersPath = join(cwd, "answers.json");
  writeFileSync(answersPath, JSON.stringify([{ method: "confirm", answer: { confirmed: true } }]));

  const answered = await cli("omp", "prompt", "--run", runId, "--answers", answersPath, "--", "a");
  assert.equal(answered.code, 0, JSON.stringify(answered.body));
  const unanswered = await cli("omp", "prompt", "--run", runId, "--", "b");
  assert.equal(unanswered.code, 1, JSON.stringify(unanswered.body));
  assert.match(String((unanswered.body.error as Json).message), /Unanswered extension UI dialog: select/);

  const types = events().map(({ event }) => event.type);
  const marker = types.indexOf("evidence_truncated");
  assert.ok(marker !== -1);
  assert.ok(types.indexOf("ui_answer") > marker);
  assert.ok(types.indexOf("ui_unanswered") > marker);
});

test("Story 5: a malformed_frame or a ui_presentation can be the event that truncates", async (t) => {
  const long = "x".repeat(20000);
  const cases = [
    { steps: [{ raw: long }], stored: [] as string[] },
    {
      // The request line fits under the limit; the presentation event after it does not.
      steps: [{ frame: { type: "extension_ui_request", id: long, method: "notify" } }],
      stored: ["extension_ui_request"],
    },
  ];
  for (const { steps, stored } of cases) {
    const { cli, events, runId } = await launch(
      t,
      stored.length === 0 ? 15000 : 30000,
      scenario({ onPrompt: [[...steps, ...settled]] }),
    );
    const prompt = await cli("omp", "prompt", "--run", runId, "--", "go");
    assert.equal(prompt.code, 0, JSON.stringify(prompt.body));

    const logged = events().map(({ event }) => event);
    const marker = logged.findIndex((event) => event.type === "evidence_truncated");
    assert.ok(marker !== -1);
    assert.deepEqual(
      logged.filter(
        (event) => event.type === "malformed_frame" || event.type === "ui_presentation",
      ),
      [],
    );
    assert.deepEqual(
      logged.filter((event) => frameType(event) === "extension_ui_request").map(frameType),
      stored,
    );
  }
});

test("Story 6: under a limit smaller than the startup events, launch reports extension errors and waiters get dropped frames whole", async (t) => {
  const update = {
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", delta: "c" },
  };
  const { data, events, socket } = await launch(
    t,
    1,
    scenario(
      {},
      {
        negotiate_protocol: {
          success: true,
          data: { protocolVersion: 2 },
          before: [
            { frame: { type: "extension_error", extensionPath: "/x/ext.ts", error: "boom" } },
          ],
        },
        get_state: { success: true, data: null, then: [{ frame: update }] },
      },
    ),
  );
  assert.deepEqual(data.unexpected, [{ extensionPath: "/x/ext.ts", error: "boom" }]);

  const waiting = hostRequest(socket, {
    op: "waitFrame",
    match: { type: "message_update" },
    afterSeq: 0,
    timeoutMs: 5000,
  });
  // The host sends no "registered" reply; a later round trip lets it read the request.
  assert.ok((await hostRequest(socket, { op: "status" })).ok);
  const state = await hostRequest(socket, {
    op: "rpc",
    command: { type: "get_state" },
    timeoutMs: 5000,
  });
  assert.ok(state.ok);
  assert.equal((state.data as Json).success, true);
  const waited = await waiting;
  assert.ok(waited.ok);
  assert.deepEqual((waited.data as Json).frame, update);
  assert.deepEqual(
    events().filter(({ event }) => frameType(event) === "message_update"),
    [],
  );
});

test("Story 5: evidence and omp stop show the cut while the prompt is still waiting", async (t) => {
  const { cli, events, runId, socket } = await launch(
    t,
    1,
    scenario({
      // No settle frames: the prompt stays open until `omp stop`.
      onPrompt: [[...bulkFrames.slice(0, 1), { frame: { type: "probe" } }]],
    }),
  );
  const waiting = hostRequest(socket, {
    op: "waitFrame",
    match: { type: "probe" },
    afterSeq: 0,
    timeoutMs: 5000,
  });
  assert.ok((await hostRequest(socket, { op: "status" })).ok);
  assert.ok(
    (
      await hostRequest(socket, {
        op: "rpc",
        command: { id: "p1", type: "prompt", message: "go" },
        timeoutMs: 5000,
      })
    ).ok,
  );
  const waited = await waiting;
  assert.ok(waited.ok);
  assert.deepEqual((waited.data as Json).frame, { type: "probe" });

  const marker = events().find(({ event }) => event.type === "evidence_truncated")!.event;
  const cut = { seq: marker.seq, maxLogBytes: 1 };
  const evidence = await cli("evidence", "--run", runId);
  const live = evidence.data.summary as Json;
  assert.deepEqual(live.evidenceTruncated, cut);
  assert.equal(live.endedAt, null);

  const stop = await cli("omp", "stop", "--run", runId);
  assert.equal(stop.code, 0, JSON.stringify(stop.body));
  assert.deepEqual((stop.data.summary as Json).evidenceTruncated, cut);
});

test("Story 6: the time backstop stops omp on a truncated log and records cap_hit", { timeout: 25000 }, async (t) => {
  const { cli, events, runId } = await launch(
    t,
    1,
    scenario({
      maxTimeBehaviour: "ignore",
      ignoreSigterm: true,
      onStdinClose: { ignore: true },
      onPrompt: [bulkFrames.slice(0, 2)],
    }),
    { args: ["--max-time", "1"], env: { OMP_VERIFY_BACKSTOP_GRACE_SEC: "1" } },
  );
  const prompt = await cli("omp", "prompt", "--run", runId, "--timeout", "12", "--", "hang");
  assert.equal(prompt.code, 1, JSON.stringify(prompt.body));
  assert.equal((prompt.body.error as Json).message, "wall-clock cap of 1 s reached");

  const logged = events().map(({ event }) => event);
  const marker = logged.findIndex((event) => event.type === "evidence_truncated");
  const capHit = logged.findIndex((event) => event.type === "cap_hit");
  assert.ok(marker !== -1 && capHit > marker, JSON.stringify(logged.map((event) => event.type)));
  assert.equal(logged[capHit]?.by, "driver");
  assert.ok(logged.findIndex((event) => event.type === "omp_exit") > capHit);
});
