import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameDecoder } from "../../src/drivers/omp/frame-decoder.ts";

function encodeChunks(
  frame: Record<string, unknown>,
  chunkId: string,
  chunkBytes: number,
): Array<Record<string, unknown>> {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  const parts: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += chunkBytes) {
    parts.push(payload.subarray(offset, offset + chunkBytes));
  }
  return parts.map((part, index) => ({
    type: "rpc_chunk",
    chunkId,
    index,
    count: parts.length,
    byteLength: payload.length,
    data: part.toString("base64"),
  }));
}

test("Story 1: FrameDecoder reassembles a 3-chunk frame in index order", () => {
  const frame = {
    type: "message_update",
    payload: { text: "alpha beta gamma delta epsilon zeta eta theta" },
  };
  const size = Math.ceil(Buffer.byteLength(JSON.stringify(frame), "utf8") / 3);
  const chunks = encodeChunks(frame, "rpc-1", size);
  assert.equal(chunks.length, 3);
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(JSON.stringify(chunks[0])), []);
  assert.deepEqual(decoder.push(JSON.stringify(chunks[1])), []);
  assert.deepEqual(decoder.push(JSON.stringify(chunks[2])), [
    { kind: "frame", frame },
  ]);
});

test("Story 1: FrameDecoder rejects interleaved chunk ids", () => {
  const first = encodeChunks({ type: "a", text: "first frame payload" }, "rpc-a", 8);
  const second = encodeChunks({ type: "b", text: "second frame payload" }, "rpc-b", 8);
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(JSON.stringify(first[0])), []);
  const decoded = decoder.push(JSON.stringify(second[0]));
  assert.equal(decoded.length, 1);
  const malformed = decoded[0];
  assert.equal(malformed.kind, "malformed");
  if (malformed.kind === "malformed") {
    assert.equal(malformed.raw, JSON.stringify(second[0]));
    assert.ok(malformed.reason.includes("interleaved"), malformed.reason);
  }
});

test("Story 1: FrameDecoder rejects a missing chunk index and recovers for the next frame", () => {
  const frame = { type: "a", text: "three chunk payload for index check" };
  const size = Math.ceil(Buffer.byteLength(JSON.stringify(frame), "utf8") / 3);
  const chunks = encodeChunks(frame, "rpc-missing", size);
  assert.equal(chunks.length, 3);
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(JSON.stringify(chunks[0])), []);
  const decoded = decoder.push(JSON.stringify(chunks[2]));
  assert.equal(decoded.length, 1);
  const malformed = decoded[0];
  assert.equal(malformed.kind, "malformed");
  if (malformed.kind === "malformed") {
    assert.ok(malformed.reason.includes("missing index"), malformed.reason);
  }
  assert.deepEqual(decoder.push(JSON.stringify({ type: "after" })), [
    { kind: "frame", frame: { type: "after" } },
  ]);
});

test("Story 1: FrameDecoder rejects a wrong byteLength", () => {
  const decoder = new FrameDecoder();
  const frame = { type: "single", text: "abc" };
  const chunks = encodeChunks(frame, "rpc-len", 1000);
  const badSingle = { ...chunks[0], byteLength: Number(chunks[0].byteLength) + 5 };
  const singleDecoded = decoder.push(JSON.stringify(badSingle));
  assert.equal(singleDecoded.length, 1);
  if (singleDecoded[0]?.kind === "malformed") {
    assert.ok(singleDecoded[0].reason.includes("byteLength"), singleDecoded[0].reason);
  } else {
    assert.fail("expected malformed for wrong total byteLength");
  }

  const partFrame = { type: "two", text: "two chunk payload with mismatch" };
  const partSize = Math.ceil(Buffer.byteLength(JSON.stringify(partFrame), "utf8") / 2);
  const twoChunks = encodeChunks(partFrame, "rpc-len2", partSize);
  assert.equal(twoChunks.length, 2);
  assert.deepEqual(decoder.push(JSON.stringify(twoChunks[0])), []);
  const badSecond = {
    ...twoChunks[1],
    byteLength: Number(twoChunks[1].byteLength) + 1,
  };
  const metadataDecoded = decoder.push(JSON.stringify(badSecond));
  assert.equal(metadataDecoded.length, 1);
  if (metadataDecoded[0]?.kind === "malformed") {
    assert.ok(
      metadataDecoded[0].reason.includes("byteLength mismatch"),
      metadataDecoded[0].reason,
    );
  } else {
    assert.fail("expected malformed for chunk byteLength mismatch");
  }
});

test("Story 1: FrameDecoder rejects invalid UTF-8 chunk bytes", () => {
  const decoder = new FrameDecoder();
  const decoded = decoder.push(
    JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-utf8",
      index: 0,
      count: 1,
      byteLength: 2,
      data: Buffer.from([0xff, 0xfe]).toString("base64"),
    }),
  );
  assert.equal(decoded.length, 1);
  const malformed = decoded[0];
  assert.equal(malformed.kind, "malformed");
  if (malformed.kind === "malformed") {
    assert.ok(malformed.reason.includes("UTF-8"), malformed.reason);
  }
});

test("Story 1: FrameDecoder rejects non-JSON lines and non-object JSON", () => {
  const decoder = new FrameDecoder();
  const badJson = decoder.push("not json");
  assert.deepEqual(badJson, [
    { kind: "malformed", raw: "not json", reason: "invalid JSON" },
  ]);
  const arrayLine = decoder.push("[1,2,3]");
  assert.equal(arrayLine.length, 1);
  assert.equal(arrayLine[0]?.kind, "malformed");
  if (arrayLine[0]?.kind === "malformed") {
    assert.equal(arrayLine[0].raw, "[1,2,3]");
    assert.ok(arrayLine[0].reason.includes("JSON object"), arrayLine[0].reason);
  }
});

test("Story 1: FrameDecoder rejects invalid chunk fields, count mismatch, bad base64, limit, and interruption", () => {
  const decoder = new FrameDecoder();
  const missingFields = decoder.push(JSON.stringify({ type: "rpc_chunk" }));
  assert.equal(missingFields[0]?.kind, "malformed");

  const partFrame = { type: "two", text: "payload split across two chunks" };
  const partSize = Math.ceil(Buffer.byteLength(JSON.stringify(partFrame), "utf8") / 2);
  const twoChunks = encodeChunks(partFrame, "rpc-count", partSize);
  assert.equal(twoChunks.length, 2);
  assert.deepEqual(decoder.push(JSON.stringify(twoChunks[0])), []);
  const wrongCount = decoder.push(
    JSON.stringify({ ...twoChunks[1], count: Number(twoChunks[1].count) + 1 }),
  );
  assert.equal(wrongCount[0]?.kind, "malformed");
  if (wrongCount[0]?.kind === "malformed") {
    assert.ok(wrongCount[0].reason.includes("count mismatch"), wrongCount[0].reason);
  }

  const badBase64 = decoder.push(
    JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-b64",
      index: 0,
      count: 1,
      byteLength: 2,
      data: "!!!",
    }),
  );
  assert.equal(badBase64[0]?.kind, "malformed");
  if (badBase64[0]?.kind === "malformed") {
    assert.ok(badBase64[0].reason.includes("base64"), badBase64[0].reason);
  }

  const limited = new FrameDecoder({ maxReassembledBytes: 5 });
  const overLimit = limited.push(
    JSON.stringify({
      type: "rpc_chunk",
      chunkId: "rpc-big",
      index: 0,
      count: 1,
      byteLength: 10,
      data: Buffer.from("0123456789").toString("base64"),
    }),
  );
  assert.equal(overLimit[0]?.kind, "malformed");
  if (overLimit[0]?.kind === "malformed") {
    assert.ok(overLimit[0].reason.includes("limit"), overLimit[0].reason);
  }

  const interrupted = new FrameDecoder();
  const interruptedChunks = encodeChunks(partFrame, "rpc-int", partSize);
  assert.equal(interruptedChunks.length, 2);
  assert.deepEqual(interrupted.push(JSON.stringify(interruptedChunks[0])), []);
  const interruptedDecoded = interrupted.push(JSON.stringify({ type: "next" }));
  assert.equal(interruptedDecoded.length, 2);
  assert.equal(interruptedDecoded[0]?.kind, "malformed");
  if (interruptedDecoded[0]?.kind === "malformed") {
    assert.ok(interruptedDecoded[0].reason.includes("interrupted"), interruptedDecoded[0].reason);
  }
  assert.deepEqual(interruptedDecoded[1], {
    kind: "frame",
    frame: { type: "next" },
  });
});
