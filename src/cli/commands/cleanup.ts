import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildPlan,
  executePlan,
  identityStatus,
  type CleanupPorts,
} from "../../core/cleanup-plan.ts";
import { VerifyError } from "../../core/errors.ts";
import { isValidRunId, readRun, runRoot, updateRunState } from "../../core/run-store.ts";
import { appendAndRebuild } from "../../drivers/omp/record.ts";
import { groupAlive, procIdentity } from "../../drivers/process/proc-identity.ts";
import { register } from "../registry.ts";

function summaryLacksEndedAt(evidenceDir: string): boolean {
  const path = join(evidenceDir, "summary.json");
  if (!existsSync(path)) {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return true;
    }
    return typeof (parsed as Record<string, unknown>).endedAt !== "string";
  } catch {
    return true;
  }
}

function killTmuxServer(socket: string): "killed" | "no_server" {
  const result = spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
  if (result.error !== undefined) {
    return "no_server";
  }
  if (result.status === 0) {
    return "killed";
  }
  const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  if (/no server running|error connecting/i.test(output)) {
    return "no_server";
  }
  const detail = output.trim().length > 0 ? output.trim() : `exit code ${result.status ?? "null"}`;
  throw new Error(`tmux -L ${socket} kill-server failed: ${detail}`);
}

register({
  path: ["cleanup"],
  summary: "Remove a run's scratch and recorded processes; keep its evidence",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to clean up",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description:
        "Show the cleanup plan only: stops only recorded processes and the run's own tmux server; removes nothing",
    },
  ],
  examples: [
    "omp-verify cleanup --run ov-20260101T000000-abcdef --dry-run",
    "omp-verify cleanup --run ov-20260101T000000-abcdef",
  ],
  async run(args, ctx) {
    const runId = typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "cleanup requires --run <id>",
        "omp-verify evidence --list",
      );
    }
    if (!isValidRunId(runId)) {
      throw new VerifyError(
        "usage",
        `Invalid run id: ${runId}`,
        "omp-verify evidence --list",
      );
    }
    const dryRun = args.options["--dry-run"] === true;
    const root = runRoot(ctx.env);
    const state = readRun(root, runId);
    const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
    const profilesDir =
      configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
        ? configuredProfilesDir
        : join(homedir(), ".omp", "profiles");
    const runDir = join(root, "runs", runId);

    const plan = buildPlan(state, runDir, profilesDir);
    const ports: CleanupPorts = {
      identity: procIdentity,
      signalGroup(pgid, signal) {
        process.kill(-pgid, signal);
      },
      groupAlive,
      async sleep(ms) {
        await delay(ms);
      },
      killTmuxServer,
      removeDir(path) {
        rmSync(path, { recursive: true, force: true });
      },
    };

    if (dryRun) {
      if (state.kind === "omp") {
        return {
          runId: state.runId,
          plan,
          done: false,
          evidenceDir: state.evidenceDir,
          wouldStop: plan.kill.map((entry) => {
            const identity = identityStatus(entry, ports);
            return {
              pid: entry.pid,
              role: entry.role,
              alive: identity !== "gone",
              identity,
            };
          }),
          wouldKillTmux: plan.tmux.map((entry) => entry.socket),
        };
      }
      return { runId: state.runId, plan, done: false, evidenceDir: state.evidenceDir };
    }

    const { failures, stopped, skipped } = await executePlan(plan, ports);
    if (state.kind === "omp" && state.cleanedAt === undefined) {
      const hostMatches = plan.kill.some(
        (entry) => entry.role === "host" && identityStatus(entry, ports) === "match",
      );
      if (!hostMatches) {
        if (summaryLacksEndedAt(state.evidenceDir)) {
          appendAndRebuild(state, {
            type: "assertion",
            name: "stopped by cleanup",
            passed: false,
          });
        }
        appendAndRebuild(state, { type: "cleanup", stopped, skipped });
      }
    }
    if (failures.length > 0) {
      const detail = failures.map((failure) => `${failure.target}: ${failure.error}`).join("; ");
      throw new VerifyError(
        "check_failed",
        `Cleanup failed for ${detail}`,
        `Fix the failing path, then run omp-verify cleanup --run ${state.runId}`,
        { runId: state.runId, plan, done: true, failures, evidenceDir: state.evidenceDir },
      );
    }

    if (state.cleanedAt === undefined) {
      updateRunState(root, runId, (current) =>
        current.cleanedAt === undefined
          ? { ...current, cleanedAt: new Date().toISOString() }
          : current,
      );
    }
    const data: Record<string, unknown> = {
      runId: state.runId,
      plan,
      done: true,
      evidenceDir: state.evidenceDir,
    };
    if (state.kind === "omp") {
      data.stopped = stopped;
      data.skipped = skipped;
    }
    return data;
  },
});
