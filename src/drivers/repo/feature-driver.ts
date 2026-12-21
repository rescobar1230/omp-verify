import { randomBytes } from "node:crypto";
import { dirname, join, sep } from "node:path";
import { gitRootFor, type RepoConfig } from "../../core/config.ts";
import type { SurfaceKind } from "../../core/detect.ts";
import { VerifyError } from "../../core/errors.ts";
import { scanLines, type MapFiles } from "../../core/feature-map.ts";
import { phasesAfterFailedDrive } from "../../core/maintain.ts";
import {
  substitute,
  type PhaseResult,
  type PlannedPhase,
  type ProofPhase,
} from "../../core/proof.ts";
import {
  evidenceMisses,
  findRunsByProofId,
  runPhase,
} from "./proof-runner.ts";

export const SURFACE_KINDS: Record<SurfaceKind, true> = {
  "omp-extension": true,
  "omp-skill": true,
  "node-cli": true,
  "python-cli": true,
};
const SURFACE_NAMES = Object.keys(SURFACE_KINDS);

export function isSurfaceKind(value: unknown): value is SurfaceKind {
  return typeof value === "string" && Object.hasOwn(SURFACE_KINDS, value);
}

export function isOmpSurface(surface: SurfaceKind): boolean {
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

export function isSetupPhase(phase: ProofPhase): boolean {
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

export function requireSurface(config: RepoConfig, configPath: string): SurfaceKind {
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

export function repoRootFor(configPath: string): string {
  const suffix = join(".omp", "skills", "verify", "config.json");
  const marker = `${sep}${suffix}`;
  if (configPath.endsWith(marker)) {
    return configPath.slice(0, configPath.length - marker.length);
  }
  return gitRootFor(dirname(configPath)) ?? dirname(configPath);
}

export function orderedFeatureFiles(files: MapFiles): string[] {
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

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function runIdFromEnvelope(envelope: unknown): string | null {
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

export function evidenceFromResult(result: PhaseResult): Record<string, unknown> | null {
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

export function errorMessageFromEnvelope(envelope: unknown): string | null {
  const record = asRecord(envelope);
  const error = record === null ? null : asRecord(record.error);
  if (error === null || typeof error.message !== "string" || error.message.length === 0) {
    return null;
  }
  return error.message;
}

export interface FeatureDriveResult {
  results: PhaseResult[];
  labels: string[];
  runIds: string[];
  evidence: Array<Record<string, unknown>>;
  failed: { index: number; result: PhaseResult; label: string } | null;
}

export async function driveFeature(input: {
  planned: PlannedPhase[];
  configPath: string;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  stepTimeoutSec: number;
  surface: SurfaceKind;
  doctorAfterFailedDrive: boolean;
}): Promise<FeatureDriveResult> {
  const proofId = randomBytes(8).toString("hex");
  const phaseEnv: NodeJS.ProcessEnv = {
    ...input.env,
    OMP_VERIFY_PROOF_ID: proofId,
  };
  const results: PhaseResult[] = [];
  const labels: string[] = [];
  const runIds: string[] = [];
  const evidence: Array<Record<string, unknown>> = [];
  let currentRunId: string | null = null;

  const executePlanned = async (
    plannedPhase: PlannedPhase,
    explicitRunId: string | null,
  ): Promise<{ result: PhaseResult; index: number }> => {
    const vars = { runId: explicitRunId ?? currentRunId, repo: input.repoRoot };
    const substituted = substitute(plannedPhase.argv, vars);
    const executedArgv = [
      "omp-verify",
      "--config",
      input.configPath,
      ...substituted.slice(1),
    ];
    const result = await runPhase(executedArgv, {
      cwd: input.repoRoot,
      env: phaseEnv,
      timeoutSec: input.stepTimeoutSec,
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

  const ompSurface = isOmpSurface(input.surface);
  let launchedRunId: string | null = null;
  let failureSeen = false;
  let failedWithoutRunId = false;
  let failedSetupPhase: ProofPhase | null = null;
  for (const plannedPhase of input.planned) {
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
      failedSetupPhase = plannedPhase.phase;
      if (runIdFromEnvelope(result.envelope) === null) {
        failedWithoutRunId = true;
      }
    }
  }

  if (input.doctorAfterFailedDrive && failedSetupPhase !== null) {
    for (const doctorPhase of phasesAfterFailedDrive(input.planned, failedSetupPhase)) {
      await executePlanned(doctorPhase, null);
    }
  }

  const adoptedRuns = failedWithoutRunId ? findRunsByProofId(input.env, proofId) : [];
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
    for (const plannedPhase of input.planned) {
      if (plannedPhase.phase === "stop") {
        await executePlanned(plannedPhase, stopRunId);
      }
    }
  }

  const cleanupTemplates = input.planned.filter((phase) => phase.phase === "cleanup");
  for (const runId of [...runIds]) {
    for (const template of cleanupTemplates) {
      await executePlanned(template, runId);
    }
  }

  const evidenceTemplates = input.planned.filter((phase) => phase.phase === "evidence");
  for (const runId of [...runIds]) {
    for (const template of evidenceTemplates) {
      const { result, index } = await executePlanned(template, runId);
      const entry = evidenceFromResult(result);
      if (entry !== null) {
        evidence.push(entry);
      }
      if (result.ok) {
        const misses = evidenceMisses(result.envelope, runId, input.env);
        if (misses.length > 0) {
          results[index] = { ...result, ok: false, failureDetail: misses.join("; ") };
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

  const failedIndex = results.findIndex((result) => !result.ok);
  const failed =
    failedIndex === -1
      ? null
      : {
          index: failedIndex,
          result: results[failedIndex] as PhaseResult,
          label: labels[failedIndex] ?? (results[failedIndex] as PhaseResult).phase,
        };
  return { results, labels, runIds, evidence, failed };
}
