import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildPlan,
  executePlan,
  type CleanupPorts,
} from "../../core/cleanup-plan.ts";
import { VerifyError } from "../../core/errors.ts";
import { readRun, runRoot, writeRunState } from "../../core/run-store.ts";
import { register } from "../registry.ts";

const NOT_SUPPORTED = "process cleanup is not supported in this driver version";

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
      description: "Show the cleanup plan only; removes nothing",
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
    if (
      runId.length === 0 ||
      runId === "." ||
      runId === ".." ||
      runId.includes("/") ||
      runId.includes("\\")
    ) {
      throw new VerifyError(
        "usage",
        `Invalid run id: ${runId}`,
        "omp-verify evidence --list",
      );
    }
    const dryRun = args.options["--dry-run"] === true;
    const root = runRoot(ctx.env);
    const state = readRun(root, runId);
    if (state.runId !== runId) {
      throw new VerifyError(
        "precondition",
        `Run state id mismatch: requested ${runId}, state.json has ${state.runId}`,
        "omp-verify evidence --list",
      );
    }
    const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
    const profilesDir =
      configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
        ? configuredProfilesDir
        : join(homedir(), ".omp", "profiles");
    const runDir = join(root, "runs", runId);

    const plan = buildPlan(state, runDir, profilesDir);
    if (dryRun) {
      return { runId: state.runId, plan, done: false, evidenceDir: state.evidenceDir };
    }

    const ports: CleanupPorts = {
      kill() {
        throw new Error(NOT_SUPPORTED);
      },
      isAlive() {
        return true;
      },
      killTmuxServer() {
        throw new Error(NOT_SUPPORTED);
      },
      removeDir(path) {
        rmSync(path, { recursive: true, force: true });
      },
    };

    const { failures } = executePlan(plan, ports);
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
      writeRunState(root, { ...state, cleanedAt: new Date().toISOString() });
    }
    return { runId: state.runId, plan, done: true, evidenceDir: state.evidenceDir };
  },
});
