import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { isPositiveFinite } from "../../drivers/omp/caps.ts";
import {
  checkFeatureMap,
  parseFeatureFile,
  type FeatureFile,
} from "../../core/feature-map.ts";
import {
  newPassId,
  planMaintain,
  type DoctorResult,
  type DoctorWhen,
  type DriveRecord,
  type MaintainReport,
} from "../../core/maintain.ts";
import {
  asRecord,
  driveFeature,
  errorMessageFromEnvelope,
  orderedFeatureFiles,
  repoRootFor,
  requireSurface,
  runIdFromEnvelope,
  type FeatureDriveResult,
} from "../../drivers/repo/feature-driver.ts";
import { gitAvailable, gitDirtyPaths, gitHead } from "../../drivers/repo/git.ts";
import {
  createReport,
  hashBytes,
  maintainReportPath,
  readReport,
  skillFileHashes,
  updateReport,
} from "../../drivers/repo/maintain-store.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import { register, valueOptionNames } from "../registry.ts";

function doctorFailureGate(passId: string, doctorFailures: number): VerifyError {
  return new VerifyError(
    "precondition",
    `Maintain pass ${passId} already has ${doctorFailures} doctor failures`,
    `omp-verify maintain outcome --pass ${passId}`,
  );
}

function failedDoctorChecks(envelope: unknown): string[] {
  const record = asRecord(envelope);
  const error = record === null ? null : asRecord(record.error);
  const context = error === null ? null : asRecord(error.context);
  const checks = context === null ? null : context.checks;
  if (!Array.isArray(checks)) {
    return [];
  }
  const parts: string[] = [];
  for (const entry of checks) {
    const check = asRecord(entry);
    if (check === null || check.ok !== false || check.required !== true) {
      continue;
    }
    const name =
      typeof check.name === "string" && check.name.length > 0 ? check.name : "check";
    const detail =
      typeof check.detail === "string" && check.detail.length > 0 ? check.detail : null;
    const fix = typeof check.fix === "string" && check.fix.length > 0 ? check.fix : null;
    let part = detail === null ? name : `${name}: ${detail}`;
    if (fix !== null) {
      part = `${part} (fix: ${fix})`;
    }
    parts.push(part);
  }
  return parts;
}

function resultError(result: FeatureDriveResult["results"][number]): string {
  if (typeof result.failureDetail === "string" && result.failureDetail.length > 0) {
    return result.failureDetail;
  }
  const failedChecks = failedDoctorChecks(result.envelope);
  if (failedChecks.length > 0) {
    return failedChecks.join("; ");
  }
  const message = errorMessageFromEnvelope(result.envelope);
  if (message !== null) {
    return message;
  }
  if (result.timedOut) {
    return "phase timed out";
  }
  return `phase exited with code ${String(result.exitCode)}`;
}

function doctorDetail(result: FeatureDriveResult["results"][number]): string {
  return result.ok ? "ok" : resultError(result);
}

function buildDriveRecord(
  feature: string,
  drive: FeatureDriveResult,
  featureSha256: string,
  configSha256: string,
): DriveRecord {
  const at = new Date().toISOString();
  const doctor: DoctorResult[] = [];
  let driveStarted = false;
  for (const result of drive.results) {
    if (result.phase === "drive") {
      driveStarted = true;
    }
    if (result.phase === "doctor") {
      const when: DoctorWhen = driveStarted ? "after-failed-drive" : "before-first-drive";
      doctor.push({
        at,
        when,
        ok: result.ok,
        detail: doctorDetail(result),
        runId: runIdFromEnvelope(result.envelope),
      });
    }
  }
  const evidenceDirs = drive.evidence
    .map((entry) => entry.evidenceDir)
    .filter((value): value is string => typeof value === "string");
  const failure = drive.failed;
  let failedStep: DriveRecord["failedStep"] = null;
  let failedCommand: DriveRecord["failedCommand"] = null;
  if (failure !== null) {
    const error = resultError(failure.result);
    failedCommand = { argv: [...failure.result.argv], error };
    if (failure.result.phase === "drive") {
      const match = /^Step (\d+): (.*)$/.exec(failure.label);
      failedStep = {
        n: match === null ? 0 : Number.parseInt(match[1] ?? "0", 10),
        action: match === null ? failure.label : (match[2] ?? ""),
        command: [...failure.result.argv],
        error,
      };
    }
  }
  return {
    feature,
    at,
    ok: failure === null,
    failedPhase: failure?.result.phase ?? null,
    failedStep,
    failedCommand,
    doctor,
    runIds: [...drive.runIds],
    evidenceDirs,
    featureSha256,
    configSha256,
  };
}

register({
  path: ["maintain", "run"],
  summary:
    "Drive every feature of a repo's verify skill live and record one maintain pass report; re-drive features with --pass",
  options: [
    {
      name: "--pass",
      type: "string",
      default: null,
      description: "Maintain pass id to re-drive into; omit to start a new pass",
    },
    {
      name: "--feature",
      type: "string[]",
      default: [],
      description: "Feature id to re-drive in an existing pass (repeatable, requires --pass)",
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
      description: "Seconds allowed for each phase subprocess before it is killed",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description: "Check preconditions and print the planned phases without starting any run or writing",
    },
  ],
  examples: [
    "omp-verify maintain run",
    "omp-verify maintain run --pass mv-20260101000000-abcdef",
    "omp-verify maintain run --pass mv-20260101000000-abcdef --feature shout",
    "omp-verify maintain run --dry-run",
  ],
  async run(args, ctx) {
    const passOption =
      typeof args.options["--pass"] === "string" ? args.options["--pass"] : null;
    const requestedFeatures = args.sequence
      .filter((entry) => entry.name === "--feature")
      .map((entry) => entry.value)
      .filter((value): value is string => typeof value === "string");
    if (passOption === null && requestedFeatures.length > 0) {
      throw new VerifyError(
        "usage",
        "Option --feature requires --pass <passId>",
        "omp-verify maintain run --pass <passId> --feature <id>",
      );
    }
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
    const featureTexts = new Map(files.features.map((entry) => [entry.file, entry.text]));
    const features: FeatureFile[] = featureFiles.map((file) => {
      const text = featureTexts.get(file);
      if (text === undefined) {
        throw new VerifyError(
          "precondition",
          `Feature file for "${file.slice(0, -3)}" is missing from ${mapDir}`,
          "omp-verify map check",
        );
      }
      return parseFeatureFile(file, text);
    });
    const featureIds = features.map((feature) => feature.id);

    const repoRoot = repoRootFor(configPath);

    let head: string | null = null;
    if (passOption === null) {
      if (!gitAvailable()) {
        throw new VerifyError(
          "precondition",
          "git is required for maintain run but was not found on PATH",
          "install git or put it on PATH, then omp-verify maintain run",
        );
      }
      head = gitHead(repoRoot);
      if (head === null) {
        throw new VerifyError(
          "precondition",
          `Repo root ${repoRoot} is not a git checkout with a resolvable HEAD`,
          "git init && git add -A && git commit -m init, then omp-verify maintain run",
        );
      }
      const dirty = gitDirtyPaths(repoRoot).filter(
        (path) => !path.startsWith(".omp/skills/verify/"),
      );
      if (dirty.length > 0) {
        const named = dirty.slice(0, 10).join(", ");
        const extra = dirty.length > 10 ? ` (and ${dirty.length - 10} more)` : "";
        throw new VerifyError(
          "precondition",
          `Working tree has changes outside .omp/skills/verify/: ${named}${extra}`,
          "commit or stash the changes outside .omp/skills/verify/, then omp-verify maintain run",
        );
      }
    }

    const selected =
      passOption !== null && requestedFeatures.length > 0 ? requestedFeatures : null;
    const ompBin =
      typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
    const planned = planMaintain({
      config,
      features,
      selected,
      ompBin,
      valueOptions: valueOptionNames(),
    });
    const stepTimeoutSec =
      typeof args.options["--step-timeout"] === "number"
        ? args.options["--step-timeout"]
        : 900;
    if (!isPositiveFinite(stepTimeoutSec)) {
      throw new VerifyError(
        "usage",
        `Option --step-timeout requires a positive finite number, got: ${String(stepTimeoutSec)}`,
        "omp-verify maintain run --help",
      );
    }

    let existingReport: MaintainReport | null = null;
    if (passOption !== null) {
      existingReport = readReport(ctx.env, passOption);
      if (resolve(existingReport.repoRoot) !== resolve(repoRoot)) {
        throw new VerifyError(
          "precondition",
          `Maintain pass ${passOption} belongs to repo ${existingReport.repoRoot}, not ${repoRoot}`,
          "omp-verify maintain run",
        );
      }
      if (existingReport.doctorFailures >= 2) {
        throw doctorFailureGate(passOption, existingReport.doctorFailures);
      }
      if (requestedFeatures.length > 0) {
        const unknown = requestedFeatures.filter((id) => !featureIds.includes(id));
        if (unknown.length > 0) {
          const listed = unknown.map((id) => `"${id}"`).join(", ");
          throw new VerifyError(
            "usage",
            `Unknown feature${unknown.length > 1 ? "s" : ""} ${listed}; available: ${featureIds.join(", ")}`,
            `omp-verify maintain run --pass ${passOption} --feature ${featureIds[0] ?? unknown[0] ?? ""}`,
          );
        }
      }
    }

    if (args.options["--dry-run"] === true) {
      return {
        dryRun: true,
        passId: passOption,
        features: planned.map((entry) => ({
          id: entry.feature,
          plan: entry.phases.map((phase) => ({
            phase: phase.phase,
            argv: phase.argv.map((arg) => arg.replaceAll("<repo>", repoRoot)),
          })),
        })),
      };
    }

    let passId: string;
    let reportPath: string;
    let doctorFailures: number;
    if (passOption === null) {
      passId = newPassId(new Date(), () => randomBytes(3).toString("hex"));
      const report: MaintainReport = {
        passId,
        createdAt: new Date().toISOString(),
        driverVersion: ctx.version,
        repoRoot,
        configPath,
        mapDir,
        base: { head: head as string, skillFiles: skillFileHashes(repoRoot) },
        features: featureIds,
        drives: [],
        doctorFailures: 0,
        marks: [],
      };
      reportPath = createReport(ctx.env, report);
      doctorFailures = report.doctorFailures;
    } else {
      passId = passOption;
      reportPath = maintainReportPath(ctx.env, passId);
      doctorFailures = existingReport?.doctorFailures ?? 0;
    }

    const driven: DriveRecord[] = [];
    for (const entry of planned) {
      const fresh = readReport(ctx.env, passId);
      if (fresh.doctorFailures >= 2) {
        throw doctorFailureGate(passId, fresh.doctorFailures);
      }
      const featureBytes = readFileSync(join(mapDir, `${entry.feature}.md`));
      const configBytes = readFileSync(configPath);
      const drive = await driveFeature({
        planned: entry.phases,
        configPath,
        repoRoot,
        env: ctx.env,
        stepTimeoutSec,
        surface,
        doctorAfterFailedDrive: true,
      });
      const record = buildDriveRecord(
        entry.feature,
        drive,
        hashBytes(featureBytes),
        hashBytes(configBytes),
      );
      const doctorFailure = record.failedPhase === "doctor" ? 1 : 0;
      const updated = updateReport(ctx.env, passId, (current) => ({
        ...current,
        drives: [...current.drives, record],
        doctorFailures: current.doctorFailures + doctorFailure,
      }));
      doctorFailures = updated.doctorFailures;
      driven.push(record);
      if (doctorFailure === 1) {
        break;
      }
    }

    const data = {
      passId,
      reportPath,
      driven,
      features: planned.map((entry) => entry.feature),
      doctorFailures,
    };
    const doctorFailed = driven.find((record) => record.failedPhase === "doctor");
    if (doctorFailed !== undefined) {
      const fix =
        doctorFailures === 1
          ? `fix the skill drift doctor names, then omp-verify maintain run --pass ${passId}`
          : `omp-verify maintain outcome --pass ${passId}`;
      throw new VerifyError(
        "check_failed",
        `Doctor failed for ${doctorFailed.feature}`,
        fix,
        data,
      );
    }
    const failedFeatures = driven
      .filter((record) => !record.ok)
      .map((record) => record.feature);
    if (failedFeatures.length > 0) {
      throw new VerifyError(
        "check_failed",
        `Maintain run failed for features: ${failedFeatures.join(", ")}`,
        `omp-verify maintain outcome --pass ${passId}`,
        data,
      );
    }
    return data;
  },
});
