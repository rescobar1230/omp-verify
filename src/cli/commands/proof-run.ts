import { randomBytes } from "node:crypto";
import { dirname, join, sep } from "node:path";
import {
  gitRootFor,
  type RepoConfig,
  type Proven,
} from "../../core/config.ts";
import type { SurfaceKind } from "../../core/detect.ts";
import { VerifyError } from "../../core/errors.ts";
import {
  checkFeatureMap,
  parseFeatureFile,
  scanLines,
  type FeatureFile,
  type MapFiles,
} from "../../core/feature-map.ts";
import {
  planProof,
  proofOutcome,
  substitute,
  type PhaseResult,
  type PlannedPhase,
  type ProofPhase,
} from "../../core/proof.ts";
import { isPositiveFinite } from "../../drivers/omp/caps.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import {
  evidenceMisses,
  findRunsByProofId,
  readConfigBytes,
  runPhase,
  writeProven,
} from "../../drivers/repo/proof-runner.ts";
import { COMMANDS, GLOBAL_OPTIONS, register } from "../registry.ts";

const SURFACE_KINDS: Record<SurfaceKind, true> = {
  "omp-extension": true,
  "omp-skill": true,
  "node-cli": true,
  "python-cli": true,
};
const SURFACE_NAMES = Object.keys(SURFACE_KINDS);

function isSurfaceKind(value: unknown): value is SurfaceKind {
  return typeof value === "string" && Object.hasOwn(SURFACE_KINDS, value);
}

function isOmpSurface(surface: SurfaceKind): boolean {
  switch (surface) {
    case "omp-extension":
    case "omp-skill":
      return true;
    case "node-cli":
    case "python-cli":
      return false;
    default: {
      const exhaustive: never = surface;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
}

function isSetupPhase(phase: ProofPhase): boolean {
  switch (phase) {
    case "launch":
    case "doctor":
    case "drive":
      return true;
    case "stop":
    case "cleanup":
    case "evidence":
      return false;
    default: {
      const exhaustive: never = phase;
      throw new Error(`Unhandled proof phase: ${String(exhaustive)}`);
    }
  }
}

function requireSurface(config: RepoConfig, configPath: string): SurfaceKind {
  const surface = config.surface;
  if (isSurfaceKind(surface)) {
    return surface;
  }
  throw new VerifyError(
    "precondition",
    `Unsupported surface value ${String(surface)} in ${configPath}; expected one of ${SURFACE_NAMES.join(", ")}`,
    `set surface in ${configPath} or rerun omp-verify init --force`,
  );
}

function repoRootFor(configPath: string): string {
  const suffix = join(".omp", "skills", "verify", "config.json");
  const marker = `${sep}${suffix}`;
  if (configPath.endsWith(marker)) {
    return configPath.slice(0, configPath.length - marker.length);
  }
  return gitRootFor(dirname(configPath)) ?? dirname(configPath);
}

function orderedFeatureFiles(files: MapFiles): string[] {
  const known = new Set(files.features.map((feature) => feature.file));
  const order: string[] = [];
  const seen = new Set<string>();
  const indexLines = (files.index ?? "").split(/\r?\n/);
  for (const entry of scanLines(indexLines)) {
    if (entry.inFence) {
      continue;
    }
    const linkPattern = /\[([^\]]*)\]\(([^)\s]+)\)/g;
    for (
      let match = linkPattern.exec(entry.text);
      match !== null;
      match = linkPattern.exec(entry.text)
    ) {
      const target = match[2] ?? "";
      if (
        !target.endsWith(".md") ||
        target.includes("/") ||
        target.includes("\\") ||
        target.includes("://") ||
        target === "README.md" ||
        !known.has(target) ||
        seen.has(target)
      ) {
        continue;
      }
      seen.add(target);
      order.push(target);
    }
  }
  return order;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function runIdFromEnvelope(envelope: unknown): string | null {
  const record = asRecord(envelope);
  if (record === null) {
    return null;
  }
  const data = asRecord(record.data);
  if (data !== null && typeof data.runId === "string") {
    return data.runId;
  }
  const error = asRecord(record.error);
  const context = error === null ? null : asRecord(error.context);
  if (context !== null && typeof context.runId === "string") {
    return context.runId;
  }
  return null;
}

function evidenceFromResult(result: PhaseResult): Record<string, unknown> | null {
  const record = asRecord(result.envelope);
  if (record === null || record.ok !== true) {
    return null;
  }
  const data = asRecord(record.data);
  if (data === null) {
    return null;
  }
  return {
    runId: data.runId,
    evidenceDir: data.evidenceDir,
    cleaned: data.cleaned,
    files: data.files,
  };
}

function errorMessageFromEnvelope(envelope: unknown): string | null {
  const record = asRecord(envelope);
  const error = record === null ? null : asRecord(record.error);
  if (error === null || typeof error.message !== "string" || error.message.length === 0) {
    return null;
  }
  return error.message;
}

function valueOptionNames(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const option of [
    ...GLOBAL_OPTIONS,
    ...COMMANDS.flatMap((command) => command.options),
  ]) {
    if (option.type !== "boolean") {
      names.add(option.name);
    }
  }
  return names;
}

register({
  path: ["proof", "run"],
  summary:
    "Prove a repo's verify skill end to end: launch, doctor, drive one feature, stop, cleanup, and confirm evidence survived; record proven in config.json",
  options: [
    {
      name: "--feature",
      type: "string",
      default: null,
      description: "Feature id to prove; defaults to the first feature in index order",
    },
    {
      name: "--omp-bin",
      type: "string",
      default: null,
      description: "Path to the omp executable; forwarded to omp launch and doctor",
    },
    {
      name: "--step-timeout",
      type: "number",
      default: 900,
      description: "Seconds allowed for each proof subprocess before it is killed",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description: "Check the map and plan the phases without starting any process or writing",
    },
  ],
  examples: [
    "omp-verify proof run",
    "omp-verify proof run --feature shout --omp-bin /path/to/omp",
    "omp-verify proof run --dry-run",
  ],
  async run(args, ctx) {
    if (ctx.config === null || ctx.configPath === null) {
      throw new VerifyError(
        "precondition",
        `No verify skill found from ${ctx.cwd}`,
        "omp-verify init",
      );
    }
    const config = ctx.config;
    const configPath = ctx.configPath;
    const surface = requireSurface(config, configPath);

    const mapDir = defaultMapDir(configPath);
    if (mapDir === null) {
      throw new VerifyError(
        "precondition",
        `No feature map for ${configPath}`,
        "omp-verify init",
      );
    }
    const files = readMapFiles(mapDir);
    const mapCheck = checkFeatureMap(files);
    if (!mapCheck.ok) {
      throw new VerifyError(
        "check_failed",
        `Feature map ${mapDir} failed map check`,
        "omp-verify map check",
        { mapCheck },
      );
    }

    const featureFiles = orderedFeatureFiles(files);
    const featureIds = featureFiles.map((file) => file.slice(0, -3));
    const requested =
      typeof args.options["--feature"] === "string" ? args.options["--feature"] : null;
    let featureId: string;
    if (requested !== null) {
      if (!featureIds.includes(requested)) {
        throw new VerifyError(
          "usage",
          `Unknown feature "${requested}"; available: ${featureIds.join(", ")}`,
          `omp-verify proof run --feature ${featureIds[0] ?? requested}`,
        );
      }
      featureId = requested;
    } else {
      featureId = featureIds[0] ?? "";
    }
    const featureEntry = files.features.find((entry) => entry.file === `${featureId}.md`);
    if (featureEntry === undefined) {
      throw new VerifyError(
        "precondition",
        `Feature file for "${featureId}" is missing from ${mapDir}`,
        "omp-verify map check",
      );
    }
    const feature: FeatureFile = parseFeatureFile(featureEntry.file, featureEntry.text);

    const ompBin =
      typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
    const planned = planProof({
      config,
      feature,
      ompBin,
      valueOptions: valueOptionNames(),
    });

    const stepTimeout = args.options["--step-timeout"];
    if (!isPositiveFinite(stepTimeout)) {
      throw new VerifyError(
        "usage",
        `Option --step-timeout requires a positive finite number, got: ${String(stepTimeout)}`,
        "omp-verify proof run --help",
      );
    }

    const repoRoot = repoRootFor(configPath);
    if (args.options["--dry-run"] === true) {
      return {
        dryRun: true,
        feature: featureId,
        surface,
        plan: planned.map((phase) => ({
          phase: phase.phase,
          argv: phase.argv.map((arg) => arg.replaceAll("<repo>", repoRoot)),
        })),
      };
    }
    const proofId = randomBytes(8).toString("hex");
    const phaseEnv: NodeJS.ProcessEnv = {
      ...ctx.env,
      OMP_VERIFY_PROOF_ID: proofId,
    };
    const startBytes = readConfigBytes(configPath);
    const results: PhaseResult[] = [];
    const labels: string[] = [];
    const runIds: string[] = [];
    const evidence: Array<Record<string, unknown>> = [];
    let currentRunId: string | null = null;

    const executePlanned = async (
      plannedPhase: PlannedPhase,
      explicitRunId: string | null,
    ): Promise<{ result: PhaseResult; index: number }> => {
      const vars = { runId: explicitRunId ?? currentRunId, repo: repoRoot };
      const substituted = substitute(plannedPhase.argv, vars);
      const executedArgv = [
        "omp-verify",
        "--config",
        configPath,
        ...substituted.slice(1),
      ];
      const result = await runPhase(executedArgv, {
        cwd: repoRoot,
        env: phaseEnv,
        timeoutSec: stepTimeout,
        phase: plannedPhase.phase,
      });
      const index = results.push(result) - 1;
      labels.push(substitute([plannedPhase.label], vars)[0] ?? plannedPhase.label);
      const runId = runIdFromEnvelope(result.envelope);
      if (runId !== null) {
        currentRunId = runId;
        if (!runIds.includes(runId)) {
          runIds.push(runId);
        }
      }
      return { result, index };
    };

    const ompSurface = isOmpSurface(surface);
    let launchedRunId: string | null = null;
    let failureSeen = false;
    let failedWithoutRunId = false;
    for (const plannedPhase of planned) {
      if (!isSetupPhase(plannedPhase.phase)) {
        continue;
      }
      if (failureSeen) {
        continue;
      }
      const { result } = await executePlanned(plannedPhase, null);
      if (plannedPhase.phase === "launch") {
        launchedRunId = runIdFromEnvelope(result.envelope);
      }
      if (!result.ok) {
        failureSeen = true;
        if (runIdFromEnvelope(result.envelope) === null) {
          failedWithoutRunId = true;
        }
      }
    }

    const adoptedRuns = failedWithoutRunId ? findRunsByProofId(ctx.env, proofId) : [];
    for (const run of adoptedRuns) {
      if (!runIds.includes(run.runId)) {
        runIds.push(run.runId);
      }
    }

    const stopRunIds: string[] = [];
    if (ompSurface) {
      if (launchedRunId !== null) {
        stopRunIds.push(launchedRunId);
      } else {
        for (const run of adoptedRuns) {
          if (run.kind === "omp" && !stopRunIds.includes(run.runId)) {
            stopRunIds.push(run.runId);
          }
        }
      }
    }
    for (const stopRunId of stopRunIds) {
      for (const plannedPhase of planned) {
        if (plannedPhase.phase === "stop") {
          await executePlanned(plannedPhase, stopRunId);
        }
      }
    }

    const cleanupTemplates = planned.filter((phase) => phase.phase === "cleanup");
    for (const runId of [...runIds]) {
      for (const template of cleanupTemplates) {
        await executePlanned(template, runId);
      }
    }

    const evidenceTemplates = planned.filter((phase) => phase.phase === "evidence");
    for (const runId of [...runIds]) {
      for (const template of evidenceTemplates) {
        const { result, index } = await executePlanned(template, runId);
        const entry = evidenceFromResult(result);
        if (entry !== null) {
          evidence.push(entry);
        }
        if (result.ok) {
          const misses = evidenceMisses(result.envelope, runId, ctx.env);
          if (misses.length > 0) {
            results[index] = { ...result, ok: false };
            labels[index] = `${labels[index] ?? template.label}: ${misses.join("; ")}`;
          }
        } else {
          const reason = errorMessageFromEnvelope(result.envelope);
          if (reason !== null) {
            labels[index] = `${labels[index] ?? template.label}: ${reason}`;
          }
        }
      }
    }

    const outcome = proofOutcome({
      results,
      runIds,
      feature: featureId,
      driverVersion: ctx.version,
      now: new Date().toISOString(),
    });
    if (!outcome.ok) {
      const failedIndex = results.findIndex((result) => !result.ok);
      const failed = results[failedIndex] ?? outcome.failed;
      const label =
        failedIndex === -1 ? failed.phase : (labels[failedIndex] ?? failed.phase);
      const failedRecord = asRecord(failed.envelope);
      const failedError = failedRecord === null ? null : asRecord(failedRecord.error);
      const ownFix =
        failedError !== null &&
        typeof failedError.fix === "string" &&
        failedError.fix.length > 0
          ? failedError.fix
          : null;
      const failedRunId = runIdFromEnvelope(failed.envelope);
      const fallbackRunId = failedRunId ?? runIds[runIds.length - 1] ?? null;
      const fix =
        ownFix ??
        (fallbackRunId === null
          ? "omp-verify evidence --list"
          : `omp-verify evidence --run ${fallbackRunId}`);
      throw new VerifyError(
        "check_failed",
        `Proof failed at ${failed.phase}: ${label}`,
        fix,
        {
          feature: featureId,
          surface,
          configPath,
          phases: results,
          runIds,
          evidence,
          proven: null,
        },
      );
    }
    const proven: Proven = outcome.proven;
    writeProven(configPath, proven, startBytes);
    return {
      feature: featureId,
      surface,
      configPath,
      phases: results,
      runIds,
      evidence,
      proven,
    };
  },
});
