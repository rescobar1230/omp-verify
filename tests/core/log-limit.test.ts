import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLogLimit,
  DEFAULT_MAX_LOG_BYTES,
  resolveMaxLogBytes,
} from "../../src/drivers/omp/log-limit.ts";

const event = { type: "rpc_out", at: "t", seq: 1, text: "é" };
// 47 characters and 48 bytes: the accented letter takes two.
const line = '{"type":"rpc_out","at":"t","seq":1,"text":"é"}\n';
const lineBytes = 48;

function limited(maxLogBytes: number, startBytes: number) {
  const written: string[] = [];
  const append = createLogLimit(maxLogBytes, startBytes, (text) => written.push(text));
  return { append, written };
}

test("Story 3: resolveMaxLogBytes takes the config value, else 64 MiB", () => {
  assert.equal(DEFAULT_MAX_LOG_BYTES, 67108864);
  assert.equal(resolveMaxLogBytes(null), 67108864);
  assert.equal(resolveMaxLogBytes({ path: "/c.json" }), 67108864);
  assert.equal(resolveMaxLogBytes({ maxLogBytes: 1, path: "/c.json" }), 1);
  assert.equal(
    resolveMaxLogBytes({ maxLogBytes: Number.MAX_SAFE_INTEGER, path: "/c.json" }),
    Number.MAX_SAFE_INTEGER,
  );
});

test("Story 4: resolveMaxLogBytes refuses anything but a positive safe integer", () => {
  for (const maxLogBytes of [0, -1, 1.5, "1000", null, Number.MAX_SAFE_INTEGER + 1, Infinity, Number.NaN]) {
    assert.throws(
      () => resolveMaxLogBytes({ maxLogBytes, path: "/c.json" }),
      { code: "usage", message: /\/c\.json launch\.maxLogBytes/ },
      String(maxLogBytes),
    );
  }
});

test("Story 5: an event that reaches the limit exactly is stored, one byte more truncates", () => {
  const exact = limited(100 + lineBytes, 100);
  assert.equal(exact.append(event, true), "stored");
  assert.deepEqual(exact.written, [line]);

  const over = limited(100 + lineBytes - 1, 100);
  assert.equal(over.append(event, true), "truncated");
  assert.deepEqual(over.written, [
    '{"type":"evidence_truncated","at":"t","seq":1,"maxLogBytes":147,"logBytes":100}\n',
  ]);
});

test("Story 5: bytes written count against the limit, whether or not they are bulk", () => {
  const { append } = limited(2 * lineBytes, 0);
  assert.equal(append(event, false), "stored");
  assert.equal(append(event, true), "stored");
  assert.equal(append(event, true), "truncated");
});

test("Story 5: after the marker a bulk event that would fit is dropped and others are stored", () => {
  const { append, written } = limited(200, 0);
  const long = { ...event, text: "x".repeat(300) };
  assert.equal(append(long, true), "truncated");
  assert.equal(append(event, true), "dropped");
  assert.equal(append(event, false), "stored");
  assert.equal(append(long, false), "stored");
  assert.equal(written.length, 3);
});

test("Story 5: a bulk event too long to serialize truncates only a limit it surely passes", () => {
  // Each NUL takes six characters in JSON, past Node's longest string.
  const huge = { ...event, text: "\0".repeat(90_000_000) };
  const small = limited(DEFAULT_MAX_LOG_BYTES, 0);
  assert.equal(small.append(huge, true), "truncated");
  assert.equal(small.written.length, 1);

  const large = limited(2 ** 30, 0);
  assert.throws(() => large.append(huge, true), RangeError);
  assert.deepEqual(large.written, []);
});
