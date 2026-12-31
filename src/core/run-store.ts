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
  statSync,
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
    maxLogBytes?: number;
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

function writeRunState(root: string, state: RunState): void {
  writeJsonAtomic(join(root, "runs", state.runId, "state.json"), state);
}

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 10000;

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

interface LockRecord {
  pid?: unknown;
  at?: unknown;
}

interface LockSnapshot {
  raw: string;
  mtimeMs: number;
  record: LockRecord | null;
}

function parseLockRecord(raw: string): LockRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as LockRecord;
  } catch {
    return null;
  }
}

function readLockSnapshot(lockPath: string): LockSnapshot | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const { mtimeMs } = statSync(lockPath);
    return { raw, mtimeMs, record: parseLockRecord(raw) };
  } catch {
    return null;
  }
}

function snapshotIsStale(snapshot: LockSnapshot, now: number): boolean {
  const record = snapshot.record;
  if (record === null) {
    return now - snapshot.mtimeMs > LOCK_STALE_MS;
  }
  const at = typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
  const hasAt = Number.isFinite(at);
  if (hasAt && now - at > LOCK_STALE_MS) {
    return true;
  }
  let hasPid = false;
  if (
    typeof record.pid === "number" &&
    Number.isInteger(record.pid) &&
    record.pid > 0
  ) {
    hasPid = true;
    if (!pidIsAlive(record.pid)) {
      return true;
    }
  }
  if (!hasAt && !hasPid) {
    return now - snapshot.mtimeMs > LOCK_STALE_MS;
  }
  return false;
}

function describeHolder(lockPath: string): string {
  const record = readLockSnapshot(lockPath)?.record ?? null;
  if (
    record !== null &&
    typeof record.pid === "number" &&
    Number.isInteger(record.pid) &&
    record.pid > 0
  ) {
    return `pid ${record.pid}`;
  }
  return "unknown pid";
}

function tryTakeOverStaleLock(lockPath: string, stale: LockSnapshot): boolean {
  const guardPath = `${lockPath}.takeover`;
  let guardFd: number;
  try {
    guardFd = openSync(guardPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    try {
      const { mtimeMs } = statSync(guardPath);
      if (Date.now() - mtimeMs > LOCK_STALE_MS) {
        rmSync(guardPath, { force: true });
      }
    } catch {
      // The takeover guard vanished; retry on the next attempt.
    }
    return false;
  }
  closeSync(guardFd);
  try {
    const current = readLockSnapshot(lockPath);
    if (
      current !== null &&
      current.raw === stale.raw &&
      current.mtimeMs === stale.mtimeMs &&
      snapshotIsStale(current, Date.now())
    ) {
      rmSync(lockPath, { force: true });
    }
  } finally {
    rmSync(guardPath, { force: true });
  }
  return true;
}

function acquireLock(lockPath: string, timeoutMs: number): () => void {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const content = `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`;
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, content);
      } catch (error) {
        closeSync(fd);
        rmSync(lockPath, { force: true });
        throw error;
      }
      closeSync(fd);
      return () => {
        const current = readLockSnapshot(lockPath);
        if (current !== null && current.raw === content) {
          rmSync(lockPath, { force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const snapshot = readLockSnapshot(lockPath);
    if (snapshot !== null && snapshotIsStale(snapshot, Date.now())) {
      if (tryTakeOverStaleLock(lockPath, snapshot)) {
        continue;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new VerifyError(
        "precondition",
        `Run state lock is held: ${lockPath} (holder ${describeHolder(lockPath)})`,
        `rerun the command; if no omp-verify process is running, remove ${lockPath}`,
      );
    }
    sleepMs(Math.min(LOCK_RETRY_MS, remaining));
  }
}

export function updateJsonFile<T>(
  path: string,
  mutate: (current: T) => T,
  opts?: { timeoutMs?: number },
): T {
  const lockPath = `${path}.lock`;
  const release = acquireLock(lockPath, opts?.timeoutMs ?? LOCK_TIMEOUT_MS);
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as T;
    const next = mutate(current);
    if (next !== current) {
      writeJsonAtomic(path, next);
    }
    return next;
  } finally {
    release();
  }
}

export function updateRunState(
  root: string,
  runId: string,
  mutate: (current: RunState) => RunState,
  opts?: { timeoutMs?: number },
): RunState {
  readRun(root, runId);
  return updateJsonFile(join(root, "runs", runId, "state.json"), mutate, opts);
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
