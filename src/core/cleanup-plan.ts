import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { VerifyError } from "./errors.ts";
import type { RunState } from "./run-store.ts";

export interface CleanupPlan {
  kill: { pid: number; pgid: number; role: string }[];
  tmux: { socket: string; window: string }[];
  remove: string[];
}

function canonicalPath(target: string): string {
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

  const validRunId =
    state.runId.length > 0 &&
    state.runId !== "." &&
    state.runId !== ".." &&
    !state.runId.includes("/") &&
    !state.runId.includes("\\");
  if (!validRunId) {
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

  return {
    kill: state.pids.map((entry) => ({ pid: entry.pid, pgid: entry.pgid, role: entry.role })),
    tmux: state.tmux === null ? [] : [{ socket: state.tmux.socket, window: state.tmux.window }],
    remove,
  };
}

export interface CleanupPorts {
  kill(pgid: number, signal: NodeJS.Signals): void;
  isAlive(pid: number): boolean;
  killTmuxServer(socket: string): void;
  removeDir(path: string): void;
}

export function executePlan(
  plan: CleanupPlan,
  ports: CleanupPorts,
): { failures: { target: string; error: string }[] } {
  const failures: { target: string; error: string }[] = [];

  for (const entry of plan.kill) {
    try {
      if (ports.isAlive(entry.pid)) {
        ports.kill(entry.pgid, "SIGTERM");
      }
    } catch (error) {
      failures.push({
        target: `pid:${entry.pid}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const entry of plan.tmux) {
    try {
      ports.killTmuxServer(entry.socket);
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

  return { failures };
}
