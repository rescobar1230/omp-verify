import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { Proven } from "../../core/config.ts";
import { VerifyError } from "../../core/errors.ts";
import type { PhaseResult, ProofPhase } from "../../core/proof.ts";
import { readRun, runRoot, writeJsonAtomic, type RunState } from "../../core/run-store.ts";

const BIN_PATH = fileURLToPath(new URL("../../../bin/omp-verify", import.meta.url));
const KILL_GRACE_MS = 5000;

function parseEnvelope(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Best effort: a process group that already exited or is not signalable must not fail the phase.
  }
}

export function readConfigBytes(configPath: string): string {
  try {
    return readFileSync(configPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Config ${configPath} cannot be read: ${reason}`,
      "rerun omp-verify proof run",
    );
  }
}

export function evidenceMisses(
  envelope: unknown,
  runId: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const record = asRecord(envelope);
  const data = record !== null && record.ok === true ? asRecord(record.data) : null;
  if (data === null) {
    return ["evidence envelope has no data"];
  }
  const misses: string[] = [];
  if (data.runId !== runId) {
    misses.push(`runId is ${String(data.runId)}`);
  }
  if (data.cleaned !== true) {
    misses.push("data.cleaned is not true");
  }
  const files = Array.isArray(data.files)
    ? data.files.filter((value): value is string => typeof value === "string")
    : [];
  for (const required of ["events.jsonl", "summary.json"]) {
    if (!files.includes(required)) {
      misses.push(`missing ${required}`);
    }
  }
  const evidenceDir = typeof data.evidenceDir === "string" ? data.evidenceDir : null;
  if (evidenceDir === null) {
    misses.push("evidenceDir missing");
  } else if (!existsSync(evidenceDir)) {
    misses.push(`evidenceDir ${evidenceDir} missing`);
  }
  try {
    const state = readRun(runRoot(env), runId);
    if (existsSync(state.scratchDir)) {
      misses.push(`scratchDir ${state.scratchDir} still exists`);
    }
  } catch {
    misses.push("scratchDir unknown: run state unreadable");
  }
  return misses;
}

export function findRunsByProofId(env: NodeJS.ProcessEnv, proofId: string): RunState[] {
  const root = runRoot(env);
  const runsDir = join(root, "runs");
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const matches: RunState[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let state: RunState;
    try {
      state = readRun(root, entry.name);
    } catch {
      continue;
    }
    if (state.proofId === proofId) {
      matches.push(state);
    }
  }
  matches.sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId),
  );
  return matches;
}

export function runPhase(
  argv: string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutSec: number;
    phase: ProofPhase;
  },
): Promise<PhaseResult> {
  const phase = opts.phase;
  const started = performance.now();
  const { promise, resolve: resolvePhase } = Promise.withResolvers<PhaseResult>();
  const child = spawn(BIN_PATH, argv.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let timedOut = false;
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      signalGroup(child.pid, "SIGTERM");
    }
    killTimer = setTimeout(() => {
      if (child.pid !== undefined) {
        signalGroup(child.pid, "SIGKILL");
      }
    }, KILL_GRACE_MS);
  }, opts.timeoutSec * 1000);

  const finish = (exitCode: number | null): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(deadlineTimer);
    clearTimeout(killTimer);
    if (timedOut && child.pid !== undefined) {
      signalGroup(child.pid, "SIGKILL");
    }
    const envelope = parseEnvelope(stdout);
    resolvePhase({
      phase,
      argv: [...argv],
      exitCode,
      ok: exitCode === 0 && !timedOut && envelope !== null,
      durationMs: Math.round(performance.now() - started),
      timedOut,
      envelope,
    });
  };

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", () => {});
  child.once("error", () => {
    finish(null);
  });
  child.once("close", (code) => {
    finish(code);
  });
  return promise;
}

export function writeProven(
  configPath: string,
  proven: Proven,
  expectedBytes: string,
): void {
  let bytes: string;
  try {
    bytes = readFileSync(configPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Config ${configPath} cannot be read to write proven: ${reason}`,
      "rerun omp-verify proof run",
    );
  }
  if (bytes !== expectedBytes) {
    throw new VerifyError(
      "precondition",
      `Config ${configPath} changed during the proof run`,
      "rerun omp-verify proof run",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Config ${configPath} is not valid JSON: ${reason}`,
      "rerun omp-verify proof run",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new VerifyError(
      "precondition",
      `Config ${configPath} is not a JSON object`,
      "rerun omp-verify proof run",
    );
  }
  const config = parsed as Record<string, unknown>;
  config.proven = proven;
  writeJsonAtomic(configPath, config);
}
