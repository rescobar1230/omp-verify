import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostRequest } from "../../src/drivers/omp/host-client.ts";
import {
  BASIC_SCENARIO_PATH,
  killRecorded,
  launchFake,
  ompEnv,
} from "../helpers.ts";

type Frame = Record<string, unknown>;

const wholeMessage = { role: "assistant", content: [{ type: "text", text: "abc" }] };
const delta = { type: "text_delta", contentIndex: 0, delta: "c" };

const update: Frame = {
  type: "message_update",
  id: "top",
  message: wholeMessage,
  assistantMessageEvent: { ...delta, partial: wholeMessage },
};
const storedUpdate: Frame = {
  type: "message_update",
  id: "top",
  assistantMessageEvent: delta,
};

const subagentUpdate: Frame = {
  type: "subagent_event",
  payload: {
    id: "sub-1",
    event: {
      type: "message_update",
      message: wholeMessage,
      assistantMessageEvent: { ...delta, partial: wholeMessage },
    },
  },
};
const storedSubagentUpdate: Frame = {
  type: "subagent_event",
  payload: {
    id: "sub-1",
    event: { type: "message_update", assistantMessageEvent: delta },
  },
};

const bareUpdate: Frame = {
  type: "message_update",
  id: "bare",
  assistantMessageEvent: delta,
};
const messageEnd: Frame = { type: "message_end", id: "end", message: wholeMessage };

/** Launches a fake omp that emits the frames above when it answers `get_state`. */
async function launchEmitter(t: TestContext) {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const scenario = JSON.parse(readFileSync(BASIC_SCENARIO_PATH, "utf8")) as {
    responses: Record<string, unknown>;
  };
  scenario.responses.get_state = {
    success: true,
    data: null,
    then: [
      { frame: update },
      { frame: subagentUpdate },
      { frame: bareUpdate },
      { frame: messageEnd },
    ],
  };
  const launch = await launchFake({ cwd, env: testEnv.env, scenario });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as { runDir: string; socket: string };
  const eventsPath = join(data.runDir, "evidence", "events.jsonl");

  const waitFrame = async (match: { type: string; id?: string }) => {
    const response = await hostRequest(data.socket, {
      op: "waitFrame",
      match,
      afterSeq: 0,
      timeoutMs: 5000,
    });
    assert.ok(response.ok);
    return response.data as { seq: number; frame: Frame };
  };
  const emit = async () => {
    // The host sends no "registered" reply. A `status` round trip started after
    // the waiters lets it read their requests before the frames exist.
    const status = await hostRequest(data.socket, { op: "status" });
    assert.ok(status.ok);
    const response = await hostRequest(data.socket, {
      op: "rpc",
      command: { type: "get_state" },
      timeoutMs: 5000,
    });
    assert.ok(response.ok);
  };
  // Parsed straight from the file: the host's own log reader reduces on read.
  const logged = (seq: number): Frame => {
    for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
      if (line.length === 0) {
        continue;
      }
      const { at: _at, seq: eventSeq, ...event } = JSON.parse(line) as Frame;
      if (eventSeq === seq) {
        return event;
      }
    }
    assert.fail(`no event with seq ${seq}`);
  };
  return { socket: data.socket, waitFrame, emit, logged };
}

test("Story 2: events.jsonl stores a message_update without the repeated message", async (t) => {
  const { waitFrame, emit, logged } = await launchEmitter(t);
  await emit();
  const end = await waitFrame({ type: "message_end" });

  // The four frames are consecutive: the fake writes them back to back.
  assert.deepEqual(logged(end.seq - 3), {
    type: "rpc_out",
    frame: storedUpdate,
    reduced: true,
  });
  assert.deepEqual(logged(end.seq - 2), {
    type: "rpc_out",
    frame: storedSubagentUpdate,
    reduced: true,
  });
  assert.deepEqual(logged(end.seq - 1), { type: "rpc_out", frame: bareUpdate });
  assert.deepEqual(logged(end.seq), { type: "rpc_out", frame: messageEnd });
});

test("Story 2: a waiter registered before a message_update gets it whole, a later one gets the stored frame", async (t) => {
  const { waitFrame, emit, logged } = await launchEmitter(t);
  const early = Promise.all([
    waitFrame({ type: "message_update", id: "top" }),
    waitFrame({ type: "subagent_event" }),
  ]);
  await emit();
  const [earlyUpdate, earlySubagent] = await early;
  assert.deepEqual(earlyUpdate.frame, update);
  assert.deepEqual(earlySubagent.frame, subagentUpdate);

  const lateUpdate = await waitFrame({ type: "message_update", id: "top" });
  const lateSubagent = await waitFrame({ type: "subagent_event" });
  assert.deepEqual(lateUpdate.frame, logged(lateUpdate.seq).frame);
  assert.deepEqual(lateUpdate.frame, storedUpdate);
  assert.deepEqual(lateSubagent.frame, logged(lateSubagent.seq).frame);
  assert.deepEqual(lateSubagent.frame, storedSubagentUpdate);
});

test("Story 2: a waiter answered from the log gets a recorded message_update as stored", async (t) => {
  const { socket, waitFrame, logged } = await launchEmitter(t);
  const recorded = await hostRequest(socket, {
    op: "record",
    event: { type: "rpc_out", frame: update },
  });
  assert.ok(recorded.ok);

  const reply = await waitFrame({ type: "message_update", id: "top" });
  assert.deepEqual(reply.frame, logged(reply.seq).frame);
});
