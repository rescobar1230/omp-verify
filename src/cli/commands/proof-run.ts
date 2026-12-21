import { VerifyError } from "../../core/errors.ts";
import {
  checkFeatureMap,
  parseFeatureFile,
  type FeatureFile,
} from "../../core/feature-map.ts";
import { planProof, proofOutcome } from "../../core/proof.ts";
import { isPositiveFinite } from "../../drivers/omp/caps.ts";
import {
  asRecord,
  driveFeature,
  orderedFeatureFiles,
  repoRootFor,
  requireSurface,
  runIdFromEnvelope,
} from "../../drivers/repo/feature-driver.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import { readConfigBytes, writeProven } from "../../drivers/repo/proof-runner.ts";
import { register, valueOptionNames } from "../registry.ts";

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
    const startBytes = readConfigBytes(configPath);
    const drive = await driveFeature({
      planned,
      configPath,
      repoRoot,
      env: ctx.env,
      stepTimeoutSec: stepTimeout,
      surface,
      doctorAfterFailedDrive: false,
    });
    const results = drive.results;
    const runIds = drive.runIds;
    const evidence = drive.evidence;

    const outcome = proofOutcome({
      results,
      runIds,
      feature: featureId,
      driverVersion: ctx.version,
      now: new Date().toISOString(),
    });
    if (!outcome.ok) {
      const failed = drive.failed?.result ?? outcome.failed;
      const label = drive.failed?.label ?? failed.phase;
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
    const proven = outcome.proven;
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
