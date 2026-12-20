import type { ErrorCode } from "../core/errors.ts";

export type Envelope =
  | { ok: true; command: string; data: unknown }
  | {
      ok: false;
      command: string;
      error: { code: ErrorCode; message: string; fix: string };
    };

export function writeEnvelope(out: NodeJS.WritableStream, env: Envelope): void {
  out.write(`${JSON.stringify(env)}\n`);
}
