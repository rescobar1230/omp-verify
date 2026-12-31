import { VerifyError } from "../../core/errors.ts";

export const DEFAULT_MAX_LOG_BYTES = 67108864;

export function resolveMaxLogBytes(config: { maxLogBytes?: unknown; path: string } | null): number {
  const value = config?.maxLogBytes;
  if (config === null || value === undefined) {
    return DEFAULT_MAX_LOG_BYTES;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new VerifyError(
      "usage",
      `Config ${config.path} launch.maxLogBytes must be a positive safe integer`,
      `edit ${config.path} so launch.maxLogBytes is a positive safe integer`,
    );
  }
  return value;
}

/**
 * Appends events to a log that starts at `startBytes`. A bulk event that would
 * take the log past `maxLogBytes` is replaced by one `evidence_truncated` marker,
 * and no later bulk event is written. Other events are always written.
 */
export function createLogLimit(
  maxLogBytes: number,
  startBytes: number,
  write: (line: string) => void,
): (
  event: { type: string; at: string; seq: number },
  bulk: boolean,
) => "stored" | "truncated" | "dropped" {
  let logBytes = startBytes;
  let truncated = false;
  return (event, bulk) => {
    if (bulk && truncated) {
      return "dropped";
    }
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line);
    if (bulk && logBytes + lineBytes > maxLogBytes) {
      truncated = true;
      const { at, seq } = event;
      write(
        `${JSON.stringify({ type: "evidence_truncated", at, seq, maxLogBytes, logBytes })}\n`,
      );
      return "truncated";
    }
    logBytes += lineBytes;
    write(line);
    return "stored";
  };
}
