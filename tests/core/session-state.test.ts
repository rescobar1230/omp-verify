import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyError } from "../../src/core/errors.ts";
import {
  checkStateExpectation,
  parseStateExpectation,
  toStateView,
  type StateExpectation,
  type StateView,
} from "../../src/core/session-state.ts";

test("Story 6 rule: parseStateExpectation parses every operator, prefers two-char operators, and reads JSON or raw string values", () => {
  assert.deepEqual(parseStateExpectation("contextUsage.percent>=70"), {
    path: "contextUsage.percent",
    op: ">=",
    value: 70,
    text: "contextUsage.percent>=70",
  });
  assert.deepEqual(parseStateExpectation("queue.count<=2"), {
    path: "queue.count",
    op: "<=",
    value: 2,
    text: "queue.count<=2",
  });
  assert.deepEqual(parseStateExpectation("isSettled!=true"), {
    path: "isSettled",
    op: "!=",
    value: true,
    text: "isSettled!=true",
  });
  assert.deepEqual(parseStateExpectation("isSettled=true"), {
    path: "isSettled",
    op: "=",
    value: true,
    text: "isSettled=true",
  });
  assert.deepEqual(parseStateExpectation("queue.count>1"), {
    path: "queue.count",
    op: ">",
    value: 1,
    text: "queue.count>1",
  });
  assert.deepEqual(parseStateExpectation("queue.steering.0<3"), {
    path: "queue.steering.0",
    op: "<",
    value: 3,
    text: "queue.steering.0<3",
  });
  assert.deepEqual(parseStateExpectation("raw.x=[1,2]"), {
    path: "raw.x",
    op: "=",
    value: [1, 2],
    text: "raw.x=[1,2]",
  });
  assert.deepEqual(parseStateExpectation('model.provider="anthropic"'), {
    path: "model.provider",
    op: "=",
    value: "anthropic",
    text: 'model.provider="anthropic"',
  });
  assert.deepEqual(parseStateExpectation("contextUsage=null"), {
    path: "contextUsage",
    op: "=",
    value: null,
    text: "contextUsage=null",
  });
  assert.deepEqual(parseStateExpectation("isSettled=notjson"), {
    path: "isSettled",
    op: "=",
    value: "notjson",
    text: "isSettled=notjson",
  });
});

test("Story 6 rule: parseStateExpectation rejects malformed input with a usage error naming the expectation and grammar", () => {
  for (const text of [
    "contextUsage.percent",
    "=5",
    "context..percent=5",
    "context-usage=5",
    "isSettled=",
  ]) {
    assert.throws(
      () => parseStateExpectation(text),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.equal(
          error.message,
          `Malformed expectation ${text}; expected <path><op><value>, e.g. contextUsage.percent>=0.7`,
        );
        assert.equal(error.fix, "omp-verify omp state --help");
        return true;
      },
      `expected malformed expectation to throw: ${text}`,
    );
  }
});

function makeView(): StateView {
  return {
    contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
    queue: { steering: ["a", "b"], followUp: ["later"], count: 3 },
    isSettled: true,
    isStreaming: false,
    hasPendingAsyncWork: false,
    todoPhases: [
      {
        name: "Build",
        tasks: [{ content: "Write tests", status: "in_progress" }],
      },
    ],
    model: { provider: "anthropic", id: "claude-haiku-4-5" },
    thinkingLevel: "high",
    sessionId: "sess-1",
    raw: { extra: true },
  };
}

test("Story 6 rule: checkStateExpectation looks up dotted paths and array indices, and a missing path never passes including !=", () => {
  const view = makeView();
  const indexMatch = checkStateExpectation(view, parseStateExpectation("queue.steering.0=a"));
  assert.deepEqual(indexMatch, {
    name: "state: queue.steering.0=a",
    passed: true,
    detail: '"a"',
  });
  const nestedMatch = checkStateExpectation(
    view,
    parseStateExpectation("todoPhases.0.tasks.0.status=in_progress"),
  );
  assert.deepEqual(nestedMatch, {
    name: "state: todoPhases.0.tasks.0.status=in_progress",
    passed: true,
    detail: '"in_progress"',
  });
  const comparison = checkStateExpectation(
    view,
    parseStateExpectation("contextUsage.percent>=70"),
  );
  assert.deepEqual(comparison, {
    name: "state: contextUsage.percent>=70",
    passed: true,
    detail: "75",
  });
  const neqTrue = checkStateExpectation(
    view,
    parseStateExpectation("queue.steering.0!=z"),
  );
  assert.equal(neqTrue.passed, true);
  const neqFalse = checkStateExpectation(
    view,
    parseStateExpectation("queue.steering.0!=a"),
  );
  assert.equal(neqFalse.passed, false);
  assert.equal(neqFalse.detail, '"a"');

  for (const text of [
    "missing.path=1",
    "missing.path!=1",
    "missing.path>0",
    "missing.path=null",
    "queue.steering.9=z",
  ]) {
    const result = checkStateExpectation(view, parseStateExpectation(text));
    assert.equal(result.passed, false, text);
    assert.equal(result.detail, "undefined", text);
    assert.equal(result.name, `state: ${text}`);
  }
});

test("Story 6 rule: checkStateExpectation matches null and deep values, and orders numbers only", () => {
  const nullView: StateView = { ...makeView(), contextUsage: null };
  assert.deepEqual(checkStateExpectation(nullView, parseStateExpectation("contextUsage=null")), {
    name: "state: contextUsage=null",
    passed: true,
    detail: "null",
  });
  assert.equal(
    checkStateExpectation(nullView, parseStateExpectation("contextUsage!=null")).passed,
    false,
  );
  assert.equal(
    checkStateExpectation(nullView, parseStateExpectation("contextUsage.missing=null")).passed,
    false,
  );
  assert.deepEqual(
    checkStateExpectation(makeView(), parseStateExpectation('queue.steering=["a","b"]')),
    {
      name: 'state: queue.steering=["a","b"]',
      passed: true,
      detail: '["a","b"]',
    },
  );
  assert.deepEqual(
    checkStateExpectation(
      makeView(),
      parseStateExpectation('model={"provider":"anthropic","id":"claude-haiku-4-5"}'),
    ),
    {
      name: 'state: model={"provider":"anthropic","id":"claude-haiku-4-5"}',
      passed: true,
      detail: '{"provider":"anthropic","id":"claude-haiku-4-5"}',
    },
  );
  assert.equal(
    checkStateExpectation(makeView(), parseStateExpectation("queue.steering!=[\"a\",\"b\"]")).passed,
    false,
  );
  const numericStringView: StateView = { ...makeView(), raw: { n: "5" } };
  const ordering = checkStateExpectation(numericStringView, parseStateExpectation("raw.n>3"));
  assert.equal(ordering.passed, false);
  assert.equal(ordering.detail, '"5"');
  assert.equal(
    checkStateExpectation(makeView(), parseStateExpectation("contextUsage.percent<80")).passed,
    true,
  );
});

test("Story 6 rule: toStateView copies reported fields, defaults missing ones to null or [], computes queue.count, and keeps raw unchanged", () => {
  const data = {
    contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
    queuedMessages: { steering: ["s1"], followUp: ["f1", "f2"] },
    isSettled: true,
    isStreaming: false,
    hasPendingAsyncWork: false,
    todoPhases: [
      {
        name: "Build",
        tasks: [
          { content: "Write tests", status: "completed" },
          { content: "Run", status: "in_progress" },
        ],
      },
    ],
    model: { provider: "anthropic", id: "claude-haiku-4-5" },
    thinkingLevel: "high",
    sessionId: "sess-1",
    extra: "kept",
  };
  assert.deepEqual(toStateView(data), {
    contextUsage: { tokens: 150000, contextWindow: 200000, percent: 75 },
    queue: { steering: ["s1"], followUp: ["f1", "f2"], count: 3 },
    isSettled: true,
    isStreaming: false,
    hasPendingAsyncWork: false,
    todoPhases: [
      {
        name: "Build",
        tasks: [
          { content: "Write tests", status: "completed" },
          { content: "Run", status: "in_progress" },
        ],
      },
    ],
    model: { provider: "anthropic", id: "claude-haiku-4-5" },
    thinkingLevel: "high",
    sessionId: "sess-1",
    raw: data,
  });

  assert.deepEqual(toStateView({}), {
    contextUsage: null,
    queue: { steering: [], followUp: [], count: 0 },
    isSettled: null,
    isStreaming: null,
    hasPendingAsyncWork: null,
    todoPhases: [],
    model: null,
    thinkingLevel: null,
    sessionId: null,
    raw: {},
  });

  assert.deepEqual(
    toStateView({
      contextUsage: { tokens: 10 },
      queuedMessageCount: 9,
      queuedMessages: { steering: ["s1"], followUp: ["f1", "f2"] },
      todoPhases: [{ name: "Partial", tasks: [{}] }],
    }),
    {
      contextUsage: { tokens: 10, contextWindow: null, percent: null },
      queue: { steering: ["s1"], followUp: ["f1", "f2"], count: 9 },
      isSettled: null,
      isStreaming: null,
      hasPendingAsyncWork: null,
      todoPhases: [{ name: "Partial", tasks: [{ content: null, status: null }] }],
      model: null,
      thinkingLevel: null,
      sessionId: null,
      raw: {
        contextUsage: { tokens: 10 },
        queuedMessageCount: 9,
        queuedMessages: { steering: ["s1"], followUp: ["f1", "f2"] },
        todoPhases: [{ name: "Partial", tasks: [{}] }],
      },
    },
  );

  assert.deepEqual(toStateView({ todoPhases: [{ tasks: [] }] }), {
    contextUsage: null,
    queue: { steering: [], followUp: [], count: 0 },
    isSettled: null,
    isStreaming: null,
    hasPendingAsyncWork: null,
    todoPhases: [{ name: null, tasks: [] }],
    model: null,
    thinkingLevel: null,
    sessionId: null,
    raw: { todoPhases: [{ tasks: [] }] },
  });
});
