import { closeSync, openSync, readSync } from "node:fs";
import type { OmpEvent } from "../../core/omp-summary.ts";

const NEWLINE = 0x0a;

function parseEvent(line: string): OmpEvent | null {
  if (line.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "type" in parsed &&
    typeof parsed.type === "string" &&
    "at" in parsed &&
    typeof parsed.at === "string"
  ) {
    return parsed as OmpEvent;
  }
  return null;
}

/**
 * Calls onEvent for each valid event, in file order. A missing file, or a parent
 * path that is not a directory, gives none, and a last line without a newline is
 * ignored. The file is read in chunks, so memory is bounded by the longest line,
 * not by the size of the log.
 */
export function forEachEvent(
  path: string,
  onEvent: (event: OmpEvent) => void,
  chunkBytes = 64 * 1024,
): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return;
    }
    throw error;
  }
  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    // Holds the start of a line that spans chunks. Lines are split on the
    // newline byte before decoding, so no character is cut in two.
    let carry = Buffer.alloc(0);
    let carried = 0;
    const keep = (from: number, to: number): void => {
      const needed = carried + to - from;
      if (needed > carry.length) {
        const grown = Buffer.allocUnsafe(Math.max(needed, carry.length * 2));
        carry.copy(grown, 0, 0, carried);
        carry = grown;
      }
      chunk.copy(carry, carried, from, to);
      carried = needed;
    };
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) {
        return;
      }
      const data = chunk.subarray(0, count);
      let start = 0;
      for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE, start)) {
        let line: string;
        if (carried === 0) {
          line = data.toString("utf8", start, end);
        } else {
          keep(start, end);
          line = carry.toString("utf8", 0, carried);
          carried = 0;
        }
        const event = parseEvent(line);
        if (event !== null) {
          onEvent(event);
        }
        start = end + 1;
      }
      keep(start, count);
    }
  } finally {
    closeSync(fd);
  }
}
