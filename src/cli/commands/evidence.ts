import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { listRuns, readRun, runRoot } from "../../core/run-store.ts";
import { register } from "../registry.ts";

function listEvidenceFiles(evidenceDir: string): string[] {
  if (!existsSync(evidenceDir)) {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        files.push(relative(evidenceDir, full).split(sep).join("/"));
      }
    }
  };
  walk(evidenceDir);
  return files.sort();
}

function readSummary(evidenceDir: string, runId: string): unknown {
  const path = join(evidenceDir, "summary.json");
  if (!existsSync(path)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Summary unreadable for ${runId}: ${reason}`,
      "Inspect the run's evidence directory",
    );
  }
}

function passedOf(evidenceDir: string, runId: string): boolean | null {
  const summary = readSummary(evidenceDir, runId);
  if (typeof summary !== "object" || summary === null) {
    return null;
  }
  const passed = (summary as Record<string, unknown>).passed;
  return typeof passed === "boolean" ? passed : null;
}

register({
  path: ["evidence"],
  summary: "Print a run's evidence path and summary.",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to show evidence for",
    },
    {
      name: "--list",
      type: "boolean",
      default: false,
      description: "List recorded runs with their pass and cleanup status",
    },
  ],
  examples: [
    "omp-verify evidence --run ov-20260101T000000-abcdef",
    "omp-verify evidence --list",
  ],
  async run(args, ctx) {
    const runId = typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    const list = args.options["--list"] === true;
    if ((runId !== null) === list) {
      throw new VerifyError(
        "usage",
        runId === null
          ? "evidence requires --run <id> or --list"
          : "Pass either --run <id> or --list, not both",
        "omp-verify evidence --list",
      );
    }

    const root = runRoot(ctx.env);
    if (list) {
      const runs = listRuns(root).map((state) => ({
        runId: state.runId,
        kind: state.kind,
        createdAt: state.createdAt,
        passed: passedOf(state.evidenceDir, state.runId),
        cleaned: state.cleanedAt !== undefined,
      }));
      return { runs };
    }

    const state = readRun(root, runId as string);
    return {
      runId: state.runId,
      evidenceDir: state.evidenceDir,
      files: listEvidenceFiles(state.evidenceDir),
      summary: readSummary(state.evidenceDir, state.runId),
      cleaned: state.cleanedAt !== undefined,
    };
  },
});
