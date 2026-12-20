import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { VerifyError } from "./errors.ts";
import { isValidRunId, type RunState } from "./run-store.ts";

export interface CleanupPlan {
  kill: { pid: number; pgid: number; role: string; startTime: string }[];
  tmux: { socket: string; window: string }[];
  remove: string[];
}

export function canonicalPath(target: string): string {
  let current = resolve(target);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    rest.unshift(basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = realpathSync(current);
  } catch {
    // Fall back to the lexical path when the ancestor cannot be resolved.
  }
  return rest.length > 0 ? join(real, ...rest) : real;
}

function isUnder(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

export function buildPlan(state: RunState, runDir: string, profilesDir: string): CleanupPlan {
  if (state.cleanedAt !== undefined) {
    return { kill: [], tmux: [], remove: [] };
  }

  const realRunDir = canonicalPath(runDir);
  const realProfilesDir = canonicalPath(profilesDir);
  const realEvidenceDir = canonicalPath(state.evidenceDir);
  const fixedEvidenceDir = canonicalPath(join(realRunDir, "evidence"));
  const expectedProfile = join(realProfilesDir, `omp-verify-${state.runId}`);

  if (!isValidRunId(state.runId)) {
    throw new VerifyError(
      "precondition",
      `Refusing run state with invalid runId: ${state.runId}`,
      "Edit the run's state.json or remove the path manually",
    );
  }

  const refuse = (recorded: string): never => {
    throw new VerifyError(
      "precondition",
      `Refusing to remove path outside the allowed roots: ${recorded}`,
      "Edit the run's state.json or remove the path manually",
    );
  };

  const checkRunPath = (recorded: string): string => {
    const candidate = canonicalPath(recorded);
    const insideRun = isUnder(realRunDir, candidate);
    const touchesEvidence =
      candidate === realEvidenceDir ||
      isUnder(realEvidenceDir, candidate) ||
      isUnder(candidate, realEvidenceDir) ||
      candidate === fixedEvidenceDir ||
      isUnder(fixedEvidenceDir, candidate) ||
      isUnder(candidate, fixedEvidenceDir);
    if (!insideRun || touchesEvidence) {
      return refuse(recorded);
    }
    return candidate;
  };

  const cleanScratch = checkRunPath(state.scratchDir);
  const remove = [cleanScratch];

  if (state.profile !== null) {
    const candidate = canonicalPath(state.profile);
    if (candidate !== expectedProfile || dirname(candidate) !== realProfilesDir) {
      refuse(state.profile);
    }
    remove.push(candidate);
  }

  const hostEntry = state.pids.find(
    (entry) => entry.role === "host" && entry.pgid === entry.pid,
  );
  const ordered = [
    ...state.pids.filter((entry) => entry.role === "host"),
    ...state.pids.filter((entry) => entry.role !== "host"),
  ];
  const kill: CleanupPlan["kill"] = [];
  const seenPgids = new Set<number>();
  for (const entry of ordered) {
    if (typeof entry.startTime !== "string" || entry.startTime.length === 0) {
      throw new VerifyError(
        "precondition",
        `Refusing recorded pid ${entry.pid} without a startTime`,
        "edit the run's state.json or stop the process manually",
      );
    }
    if (
      entry.pgid !== entry.pid &&
      !(hostEntry !== undefined && entry.pgid === hostEntry.pgid)
    ) {
      throw new VerifyError(
        "precondition",
        `Refusing recorded pid ${entry.pid} with pgid ${entry.pgid} outside its own process group`,
        "edit the run's state.json or stop the process manually",
      );
    }
    if (seenPgids.has(entry.pgid)) {
      continue;
    }
    seenPgids.add(entry.pgid);
    kill.push({
      pid: entry.pid,
      pgid: entry.pgid,
      role: entry.role,
      startTime: entry.startTime,
    });
  }

  if (state.tmux !== null && state.tmux.socket !== `omp-verify-${state.runId}`) {
    throw new VerifyError(
      "precondition",
      `Refusing tmux socket not owned by this run: ${state.tmux.socket}`,
      "edit the run's state.json or stop the process manually",
    );
  }
  const tmux =
    state.tmux === null ? [] : [{ socket: state.tmux.socket, window: state.tmux.window }];

  return {
    kill,
    tmux,
    remove,
  };
}

export interface CleanupPorts {
  identity(pid: number): { alive: false } | { alive: true; startTime: string };
  signalGroup(pgid: number, signal: NodeJS.Signals): void;
  groupAlive(pgid: number): boolean;
  sleep(ms: number): Promise<void>;
  killTmuxServer(socket: string): "killed" | "no_server";
  removeDir(path: string): void;
}

export interface CleanupResult {
  stopped: { pid: number; role: string; signal: "SIGTERM" | "SIGKILL" }[];
  skipped: { pid: number | null; socket?: string; role: string; reason: "gone" | "reused" }[];
  failures: { target: string; error: string }[];
}

const POLL_MS = 100;

export function identityStatus(
  entry: { pid: number; startTime: string },
  ports: Pick<CleanupPorts, "identity">,
): "match" | "reused" | "gone" {
  const identity = ports.identity(entry.pid);
  if (!identity.alive) {
    return "gone";
  }
  return identity.startTime === entry.startTime ? "match" : "reused";
}

async function waitForGroupExit(
  ports: CleanupPorts,
  pgid: number,
  waitMs: number,
): Promise<boolean> {
  let waited = 0;
  while (ports.groupAlive(pgid)) {
    if (waited >= waitMs) {
      return false;
    }
    const step = Math.min(POLL_MS, waitMs - waited);
    await ports.sleep(step);
    waited += step;
  }
  return true;
}

export async function executePlan(
  plan: CleanupPlan,
  ports: CleanupPorts,
  timing?: { termWaitMs: number; killWaitMs: number },
): Promise<CleanupResult> {
  const termWaitMs = timing?.termWaitMs ?? 5000;
  const killWaitMs = timing?.killWaitMs ?? 2000;
  const stopped: CleanupResult["stopped"] = [];
  const skipped: CleanupResult["skipped"] = [];
  const failures: CleanupResult["failures"] = [];

  for (const entry of plan.kill) {
    const status = identityStatus(entry, ports);
    if (status === "gone" || status === "reused") {
      skipped.push({ pid: entry.pid, role: entry.role, reason: status });
      continue;
    }
    try {
      ports.signalGroup(entry.pgid, "SIGTERM");
      stopped.push({ pid: entry.pid, role: entry.role, signal: "SIGTERM" });
    } catch (error) {
      failures.push({
        target: `pid:${entry.pid}`,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const deadAfterTerm = await waitForGroupExit(ports, entry.pgid, termWaitMs);
    if (deadAfterTerm) {
      continue;
    }
    const recheck = identityStatus(entry, ports);
    if (recheck === "reused") {
      const index = stopped.findIndex(
        (item) => item.pid === entry.pid && item.role === entry.role,
      );
      if (index !== -1) {
        stopped.splice(index, 1);
      }
      skipped.push({ pid: entry.pid, role: entry.role, reason: recheck });
      continue;
    }
    try {
      ports.signalGroup(entry.pgid, "SIGKILL");
      const record = stopped.find(
        (item) => item.pid === entry.pid && item.role === entry.role,
      );
      if (record === undefined) {
        stopped.push({ pid: entry.pid, role: entry.role, signal: "SIGKILL" });
      } else {
        record.signal = "SIGKILL";
      }
    } catch (error) {
      failures.push({
        target: `pid:${entry.pid}`,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const deadAfterKill = await waitForGroupExit(ports, entry.pgid, killWaitMs);
    if (!deadAfterKill) {
      failures.push({ target: `pid:${entry.pid}`, error: "still alive after SIGKILL" });
    }
  }

  for (const entry of plan.tmux) {
    try {
      const outcome = ports.killTmuxServer(entry.socket);
      if (outcome === "no_server") {
        skipped.push({
          pid: null,
          socket: entry.socket,
          role: "tmux",
          reason: "gone",
        });
      }
    } catch (error) {
      failures.push({
        target: `tmux:${entry.socket}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const path of plan.remove) {
    try {
      ports.removeDir(path);
    } catch (error) {
      failures.push({
        target: path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { stopped, skipped, failures };
}
