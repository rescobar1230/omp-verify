import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Caps } from "../drivers/omp/caps.ts";
import type { ExtensionStatus } from "../drivers/omp/extensions.ts";
import { VerifyError } from "./errors.ts";

export function isValidRunId(runId: string): boolean {
  return (
    runId.length > 0 &&
    runId !== "." &&
    runId !== ".." &&
    !runId.includes("/") &&
    !runId.includes("\\")
  );
}

export function assertOwnedTmuxSocket(runId: string, socket: string): void {
  if (socket !== `omp-verify-${runId}`) {
    throw new VerifyError(
      "precondition",
      `Refusing tmux socket not owned by this run: ${socket}`,
      "edit the run's state.json or stop the process manually",
    );
  }
}

export interface RunState {
  runId: string;
  kind: "cli" | "omp";
  createdAt: string;
  proofId?: string;
  scratchDir: string;
  evidenceDir: string;
  pids: { pid: number; pgid: number; role: string; startTime?: string }[];
  tmux: { socket: string; window: string } | null;
  profile: string | null;
  omp?: {
    lane: "rpc" | "tmux";
    bin: string;
    version: string;
    args: string[];
    profileName: string;
    socket: string | null;
    extensions: ExtensionStatus[];
    skills?: { path: string; source: "config" | "option"; name: string; copiedTo: string }[];
    caps?: Caps;
    model?: {
      provider: string;
      id: string;
      thinkingLevel: string;
      source: "option" | "config" | "default";
    };
  };
  cleanedAt?: string;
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
  const proofId = process.env.OMP_VERIFY_PROOF_ID;
  const state: RunState = {
    runId,
    kind,
    createdAt: new Date().toISOString(),
    ...(proofId !== undefined && proofId.length > 0 ? { proofId } : {}),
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
  if (!isValidRunId(runId)) {
    throw new VerifyError(
      "precondition",
      `Invalid run id: ${runId}`,
      "omp-verify evidence --list",
    );
  }
  const path = join(root, "runs", runId, "state.json");
  if (!existsSync(path)) {
    throw new VerifyError(
      "precondition",
      `Run not found: ${runId}`,
      "omp-verify evidence --list",
    );
  }
  let state: RunState;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("state is not an object");
    }
    state = parsed as RunState;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Run state unreadable for ${runId}: ${reason}`,
      "omp-verify evidence --list",
    );
  }
  if (state.runId !== runId) {
    throw new VerifyError(
      "precondition",
      `Run state id mismatch: requested ${runId}, state.json has ${state.runId}`,
      "omp-verify evidence --list",
    );
  }
  return state;
}

export function writeRunState(root: string, state: RunState): void {
  writeJsonAtomic(join(root, "runs", state.runId, "state.json"), state);
}

export function listRuns(root: string): RunState[] {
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
  const states: RunState[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!existsSync(join(runsDir, entry.name, "state.json"))) {
      continue;
    }
    states.push(readRun(root, entry.name));
  }
  states.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || a.runId.localeCompare(b.runId),
  );
  return states;
}
