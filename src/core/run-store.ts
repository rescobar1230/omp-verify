import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VerifyError } from "./errors.ts";

export interface RunState {
  runId: string;
  kind: "cli" | "omp";
  createdAt: string;
  scratchDir: string;
  evidenceDir: string;
  pids: { pid: number; pgid: number; role: string }[];
  tmux: { socket: string; window: string } | null;
  profile: string | null;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup of the temp file
    }
    throw error;
  }
}

export function runRoot(env: NodeJS.ProcessEnv): string {
  const configured = env.OMP_VERIFY_HOME;
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  return join(homedir(), ".omp", "agent", "omp-verify");
}

export function createRun(root: string, kind: RunState["kind"], runId: string): RunState {
  const runDir = join(root, "runs", runId);
  const scratchDir = join(runDir, "scratch");
  const evidenceDir = join(runDir, "evidence");
  mkdirSync(scratchDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  const state: RunState = {
    runId,
    kind,
    createdAt: new Date().toISOString(),
    scratchDir,
    evidenceDir,
    pids: [],
    tmux: null,
    profile: null,
  };
  writeRunState(root, state);
  return state;
}

export function readRun(root: string, runId: string): RunState {
  const path = join(root, "runs", runId, "state.json");
  if (!existsSync(path)) {
    throw new VerifyError(
      "precondition",
      `Run not found: ${runId}`,
      "omp-verify evidence --list",
    );
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("state is not an object");
    }
    return parsed as RunState;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Run state unreadable for ${runId}: ${reason}`,
      "omp-verify evidence --list",
    );
  }
}

export function writeRunState(root: string, state: RunState): void {
  writeJsonAtomic(join(root, "runs", state.runId, "state.json"), state);
}
