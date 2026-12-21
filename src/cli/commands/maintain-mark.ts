import { resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { checkMark, type Mark } from "../../core/maintain.ts";
import { repoRootFor } from "../../drivers/repo/feature-driver.ts";
import {
  collectCurrentMap,
  readReport,
  updateReport,
} from "../../drivers/repo/maintain-store.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import { register } from "../registry.ts";

type MarkRequest =
  | { kind: "drift"; note: string }
  | { kind: "regression"; note: string }
  | { kind: "unreachable"; prerequisite: string };

function markFix(passId: string, featureId: string, request: MarkRequest): string {
  switch (request.kind) {
    case "drift":
      return `omp-verify maintain mark --pass ${passId} --feature ${featureId} --drift --note ${JSON.stringify(request.note)}`;
    case "regression":
      return `omp-verify maintain mark --pass ${passId} --feature ${featureId} --regression --note ${JSON.stringify(request.note)}`;
    case "unreachable":
      return `omp-verify maintain mark --pass ${passId} --feature ${featureId} --unreachable --prerequisite ${JSON.stringify(request.prerequisite)}`;
    default: {
      const exhaustive: never = request;
      throw new Error(`Unhandled mark request: ${JSON.stringify(exhaustive)}`);
    }
  }
}

register({
  path: ["maintain", "mark"],
  summary: "Record a failed feature as map drift, a product regression, or verified-unreachable in a maintain pass report",
  options: [
    {
      name: "--pass",
      type: "string",
      default: null,
      description: "Maintain pass id to mark a feature in",
    },
    {
      name: "--feature",
      type: "string",
      default: null,
      description: "Feature id in the current map to mark",
    },
    {
      name: "--drift",
      type: "boolean",
      default: false,
      description: "Record map drift; requires --note",
    },
    {
      name: "--regression",
      type: "boolean",
      default: false,
      description: "Record a product regression; requires --note and a failed drive",
    },
    {
      name: "--unreachable",
      type: "boolean",
      default: false,
      description: "Record verified-unreachable; requires --prerequisite and a failed drive",
    },
    {
      name: "--note",
      type: "string",
      default: null,
      description: "Note describing the drift or regression",
    },
    {
      name: "--prerequisite",
      type: "string",
      default: null,
      description: "Missing prerequisite already stated in the feature's Preconditions or Gotchas",
    },
  ],
  examples: [
    'omp-verify maintain mark --pass mv-20260101000000-abcdef --feature shout --drift --note "tool renamed to yell"',
    'omp-verify maintain mark --pass mv-20260101000000-abcdef --feature shout --regression --note "execute throws"',
    'omp-verify maintain mark --pass mv-20260101000000-abcdef --feature shout --unreachable --prerequisite "YELL_TOKEN"',
  ],
  notes: [
    "Prints {passId, mark} and appends the mark to report.marks.",
    "--unreachable records the route from the failed drive (phase, step, command, error).",
    "The prerequisite must appear in the feature's Preconditions or Gotchas; if the map omits it, add it to Gotchas and re-drive.",
    "Regression and unreachable marks go stale after a later drive of that feature; drift marks stay current.",
  ],
  async run(args, ctx) {
    const passOption =
      typeof args.options["--pass"] === "string" && args.options["--pass"].length > 0
        ? args.options["--pass"]
        : null;
    if (passOption === null) {
      throw new VerifyError(
        "usage",
        "maintain mark requires --pass <passId>",
        "omp-verify maintain mark --help",
      );
    }
    const featureValues = args.sequence
      .filter((entry) => entry.name === "--feature")
      .map((entry) => entry.value)
      .filter((value): value is string => typeof value === "string");
    const featureId = featureValues[0] ?? null;

    const isDrift = args.options["--drift"] === true;
    const isRegression = args.options["--regression"] === true;
    const isUnreachable = args.options["--unreachable"] === true;
    const kinds = [isDrift, isRegression, isUnreachable].filter(Boolean).length;
    if (kinds !== 1) {
      throw new VerifyError(
        "usage",
        "maintain mark takes exactly one of --drift, --regression, or --unreachable",
        "omp-verify maintain mark --help",
      );
    }
    if (featureId === null || featureId.trim().length === 0) {
      throw new VerifyError(
        "usage",
        "maintain mark requires --feature <id>",
        "omp-verify maintain mark --help",
      );
    }
    const rawNote = typeof args.options["--note"] === "string" ? args.options["--note"] : null;
    const rawPrerequisite =
      typeof args.options["--prerequisite"] === "string"
        ? args.options["--prerequisite"]
        : null;
    let request: MarkRequest;
    if (isDrift) {
      if (rawNote === null || rawNote.trim().length === 0) {
        throw new VerifyError(
          "usage",
          "--drift requires --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      if (rawPrerequisite !== null) {
        throw new VerifyError(
          "usage",
          "--prerequisite cannot be used with --drift; use --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      request = { kind: "drift", note: rawNote };
    } else if (isRegression) {
      if (rawNote === null || rawNote.trim().length === 0) {
        throw new VerifyError(
          "usage",
          "--regression requires --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      if (rawPrerequisite !== null) {
        throw new VerifyError(
          "usage",
          "--prerequisite cannot be used with --regression; use --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      request = { kind: "regression", note: rawNote };
    } else {
      if (rawPrerequisite === null || rawPrerequisite.trim().length === 0) {
        throw new VerifyError(
          "usage",
          "verified-unreachable needs the missing prerequisite",
          "omp-verify maintain mark --help",
        );
      }
      if (rawNote !== null) {
        throw new VerifyError(
          "usage",
          "--note cannot be used with --unreachable; use --prerequisite <text>",
          "omp-verify maintain mark --help",
        );
      }
      request = { kind: "unreachable", prerequisite: rawPrerequisite };
    }

    if (ctx.config === null || ctx.configPath === null) {
      throw new VerifyError(
        "precondition",
        `No verify skill found from ${ctx.cwd}`,
        "omp-verify init",
      );
    }
    const configPath = ctx.configPath;
    const mapDir = defaultMapDir(configPath);
    if (mapDir === null) {
      throw new VerifyError(
        "precondition",
        `No feature map for ${configPath}`,
        "omp-verify init",
      );
    }
    readMapFiles(mapDir);
    const repoRoot = repoRootFor(configPath);

    const report = readReport(ctx.env, passOption);
    if (resolve(report.repoRoot) !== resolve(repoRoot)) {
      throw new VerifyError(
        "precondition",
        `Maintain pass ${passOption} belongs to repo ${report.repoRoot}, not ${repoRoot}`,
        "omp-verify maintain run",
      );
    }

    let mark: Mark | null = null;
    updateReport(ctx.env, passOption, (current) => {
      if (resolve(current.repoRoot) !== resolve(repoRoot)) {
        throw new VerifyError(
          "precondition",
          `Maintain pass ${passOption} belongs to repo ${current.repoRoot}, not ${repoRoot}`,
          "omp-verify maintain run",
        );
      }
      const { currentFeatures, configSha256 } = collectCurrentMap(
        configPath,
        mapDir,
        readMapFiles(mapDir),
      );
      const feature = currentFeatures.find((entry) => entry.id === featureId);
      if (feature === undefined) {
        const ids = currentFeatures.map((entry) => entry.id);
        const firstId = ids[0];
        if (firstId === undefined) {
          throw new VerifyError(
            "usage",
            `Unknown feature "${featureId}"; the current map has no features`,
            "omp-verify map check",
          );
        }
        throw new VerifyError(
          "usage",
          `Unknown feature "${featureId}"; available: ${ids.join(", ")}`,
          markFix(passOption, firstId, request),
        );
      }
      const checked = checkMark({
        report: current,
        feature: { id: feature.id, file: feature.file, sha256: feature.sha256 },
        configSha256,
        request,
        now: new Date().toISOString(),
      });
      mark = checked;
      return { ...current, marks: [...current.marks, checked] };
    });
    if (mark === null) {
      throw new VerifyError(
        "precondition",
        `Maintain mark for pass ${passOption} was not recorded`,
        "omp-verify maintain run",
      );
    }
    return { passId: passOption, mark };
  },
});
