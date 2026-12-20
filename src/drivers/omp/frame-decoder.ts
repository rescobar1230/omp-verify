export type DecodedFrame =
  | { kind: "frame"; frame: Record<string, unknown> }
  | { kind: "malformed"; raw: string; reason: string };

interface PendingChunk {
  chunkId: string;
  nextIndex: number;
  count: number;
  byteLength: number;
  parts: Buffer[];
  bytes: number;
}

export class FrameDecoder {
  private readonly maxReassembledBytes: number;
  private pending: PendingChunk | null = null;

  constructor(limits?: { maxReassembledBytes: number }) {
    this.maxReassembledBytes = limits?.maxReassembledBytes ?? 64 * 1024 * 1024;
  }

  push(line: string): DecodedFrame[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [{ kind: "malformed", raw: line, reason: "invalid JSON" }];
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return [{ kind: "malformed", raw: line, reason: "frame is not a JSON object" }];
    }
    // JSON.parse output checked as a plain object; fields are validated on use.
    const record = parsed as Record<string, unknown>;
    if (record.type === "rpc_chunk") {
      return this.pushChunk(record, line);
    }
    const outputs: DecodedFrame[] = [];
    if (this.pending !== null) {
      this.pending = null;
      outputs.push({ kind: "malformed", raw: line, reason: "interrupted rpc_chunk sequence" });
    }
    outputs.push({ kind: "frame", frame: record });
    return outputs;
  }

  private pushChunk(chunk: Record<string, unknown>, raw: string): DecodedFrame[] {
    const malformed = (reason: string, rawValue: string = raw): DecodedFrame[] => {
      this.pending = null;
      return [{ kind: "malformed", raw: rawValue, reason }];
    };
    const chunkId =
      typeof chunk.chunkId === "string" && chunk.chunkId.length > 0 ? chunk.chunkId : null;
    const index =
      typeof chunk.index === "number" && Number.isInteger(chunk.index) && chunk.index >= 0
        ? chunk.index
        : null;
    const count =
      typeof chunk.count === "number" && Number.isInteger(chunk.count) && chunk.count > 0
        ? chunk.count
        : null;
    const byteLength =
      typeof chunk.byteLength === "number" &&
      Number.isInteger(chunk.byteLength) &&
      chunk.byteLength >= 0
        ? chunk.byteLength
        : null;
    const data = typeof chunk.data === "string" ? chunk.data : null;
    if (chunkId === null || index === null || count === null || byteLength === null || data === null) {
      return malformed("rpc_chunk has missing or invalid fields");
    }
    if (index >= count) {
      return malformed(`rpc_chunk index ${index} is out of range for count ${count}`);
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) {
      return malformed("rpc_chunk data is not valid base64");
    }
    if (byteLength > this.maxReassembledBytes) {
      return malformed(`rpc_chunk byteLength ${byteLength} exceeds reassembly limit`);
    }
    if (this.pending === null) {
      if (index !== 0) {
        return malformed(`rpc_chunk missing index 0 (got ${index})`);
      }
      this.pending = {
        chunkId,
        nextIndex: 0,
        count,
        byteLength,
        parts: [],
        bytes: 0,
      };
    } else {
      if (this.pending.chunkId !== chunkId) {
        const expected = this.pending.chunkId;
        return malformed(
          `interleaved rpc_chunk id ${chunkId} while reassembling ${expected}`,
        );
      }
      if (count !== this.pending.count) {
        return malformed(
          `rpc_chunk count mismatch: expected ${this.pending.count}, got ${count}`,
        );
      }
      if (byteLength !== this.pending.byteLength) {
        return malformed(
          `rpc_chunk byteLength mismatch: expected ${this.pending.byteLength}, got ${byteLength}`,
        );
      }
      if (index !== this.pending.nextIndex) {
        return malformed(
          `rpc_chunk missing index ${this.pending.nextIndex} (got ${index})`,
        );
      }
    }
    const pending = this.pending;
    const part = Buffer.from(data, "base64");
    pending.bytes += part.length;
    if (pending.bytes > this.maxReassembledBytes) {
      return malformed("rpc_chunk sequence exceeds reassembly limit");
    }
    pending.parts.push(part);
    pending.nextIndex += 1;
    if (pending.nextIndex < pending.count) {
      return [];
    }
    this.pending = null;
    if (pending.bytes !== pending.byteLength) {
      return [
        {
          kind: "malformed",
          raw,
          reason: `rpc_chunk byteLength mismatch: expected ${pending.byteLength}, got ${pending.bytes}`,
        },
      ];
    }
    const assembled = Buffer.concat(pending.parts);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(assembled);
    } catch {
      return [{ kind: "malformed", raw, reason: "rpc_chunk data is not valid UTF-8" }];
    }
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return [{ kind: "malformed", raw: text, reason: "reassembled rpc_chunk is not valid JSON" }];
    }
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
      return [
        { kind: "malformed", raw: text, reason: "reassembled frame is not a JSON object" },
      ];
    }
    // JSON.parse output checked as a plain object; fields are validated on use.
    const record = frame as Record<string, unknown>;
    return [{ kind: "frame", frame: record }];
  }
}
