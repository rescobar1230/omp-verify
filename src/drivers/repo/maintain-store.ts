import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import {
  checkFeatureMap,
  parseFeatureFile,
  type FeatureFile,
  type MapFiles,
} from "../../core/feature-map.ts";
import { isValidPassId, type MaintainReport } from "../../core/maintain.ts";
import { runRoot, updateJsonFile, writeJsonAtomic } from "../../core/run-store.ts";
import { orderedFeatureFiles } from "./feature-driver.ts";

export function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function skillFileHashes(repoRoot: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (absoluteDir: string, relativeDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(absoluteDir, entry.name);
      const rel = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files[rel] = hashBytes(readFileSync(full));
      }
    }
  };
  walk(join(repoRoot, ".omp", "skills", "verify"), ".omp/skills/verify");
  return files;
}

export interface CurrentMaintainFeature {
  id: string;
  file: FeatureFile;
  sha256: string;
}

export function collectCurrentMap(
  configPath: string,
  mapDir: string,
  files: MapFiles,
): {
  currentFeatures: CurrentMaintainFeature[];
  configSha256: string;
  mapCheckOk: boolean;
} {
  const texts = new Map(files.features.map((entry) => [entry.file, entry.text]));
  const currentFeatures: CurrentMaintainFeature[] = [];
  for (const file of orderedFeatureFiles(files)) {
    const text = texts.get(file);
    if (text === undefined) {
      continue;
    }
    const parsed = parseFeatureFile(file, text);
    currentFeatures.push({
      id: parsed.id,
      file: parsed,
      sha256: hashBytes(readFileSync(join(mapDir, file))),
    });
  }
  return {
    currentFeatures,
    configSha256: hashBytes(readFileSync(configPath)),
    mapCheckOk: checkFeatureMap(files).ok,
  };
}

export function maintainReportPath(env: NodeJS.ProcessEnv, passId: string): string {
  return join(runRoot(env), "maintain", passId, "report.json");
}

function assertPassId(passId: string): void {
  if (!isValidPassId(passId)) {
    throw new VerifyError(
      "precondition",
      `Invalid maintain pass id: ${passId}`,
      "omp-verify maintain run",
    );
  }
}

function missingReportError(passId: string): VerifyError {
  return new VerifyError(
    "precondition",
    `Maintain report not found for pass ${passId}`,
    "omp-verify maintain run",
  );
}

export function createReport(env: NodeJS.ProcessEnv, report: MaintainReport): string {
  assertPassId(report.passId);
  const path = maintainReportPath(env, report.passId);
  const passDir = dirname(path);
  mkdirSync(dirname(passDir), { recursive: true });
  try {
    mkdirSync(passDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new VerifyError(
        "precondition",
        `Maintain report already exists for pass ${report.passId}`,
        `omp-verify maintain run --pass ${report.passId}`,
      );
    }
    throw error;
  }
  writeJsonAtomic(path, report);
  return path;
}

export function readReport(env: NodeJS.ProcessEnv, passId: string): MaintainReport {
  assertPassId(passId);
  const path = maintainReportPath(env, passId);
  if (!existsSync(path)) {
    throw missingReportError(passId);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Maintain report unreadable for pass ${passId}: ${reason}`,
      "omp-verify maintain run",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new VerifyError(
      "precondition",
      `Maintain report unreadable for pass ${passId}: not a JSON object`,
      "omp-verify maintain run",
    );
  }
  return parsed as MaintainReport;
}

export function updateReport(
  env: NodeJS.ProcessEnv,
  passId: string,
  mutate: (report: MaintainReport) => MaintainReport,
): MaintainReport {
  assertPassId(passId);
  const path = maintainReportPath(env, passId);
  if (!existsSync(path)) {
    throw missingReportError(passId);
  }
  return updateJsonFile<MaintainReport>(path, mutate);
}
