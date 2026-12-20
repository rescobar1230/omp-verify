import { basename, join } from "node:path";
import { detectRepo, runCommandFor, type SurfaceKind } from "../../core/detect.ts";
import { VerifyError } from "../../core/errors.ts";
import {
  checkFeatureMap,
  type MapCheck,
  type MapFiles,
} from "../../core/feature-map.ts";
import { featureCandidatesForSurface, planInit } from "../../core/skill-template.ts";
import { isPositiveFinite } from "../../drivers/omp/caps.ts";
import { readMapFiles } from "../../drivers/repo/map-files.ts";
import { repoFiles } from "../../drivers/repo/repo-files.ts";
import { applyInitPlan } from "../../drivers/repo/write-skill.ts";
import { requireSurface, resolveRepoRoot } from "./detect.ts";
import { register } from "../registry.ts";

function mapCheckError(
  repoRoot: string,
  skillDir: string,
  mapCheck: MapCheck,
  data: unknown,
): VerifyError {
  const featuresAbs = join(repoRoot, skillDir, "features");
  let rule = "map-check";
  let detail = "";
  let fix = `Inspect ${join(featuresAbs, "README.md")}`;
  const indexProblem = mapCheck.index.problems[0];
  if (indexProblem !== undefined) {
    rule = indexProblem.rule;
    detail = indexProblem.message;
  } else {
    for (const feature of mapCheck.features) {
      const problem = feature.problems[0];
      if (problem !== undefined) {
        rule = problem.rule;
        detail = `${feature.file}:${problem.line}: ${problem.message}`;
        fix = `${join(featuresAbs, feature.file)}:${problem.line}: ${problem.message}`;
        break;
      }
    }
  }
  if (rule === "map-empty") {
    fix = `write one feature file under ${featuresAbs}/ following features/README.md, then run omp-verify map check`;
  }
  return new VerifyError(
    "check_failed",
    `Feature map ${featuresAbs} failed map check (${rule}): ${detail}`,
    fix,
    data,
  );
}

function mapFilesFromPlan(
  skillDir: string,
  files: Array<{ path: string; text: string }>,
): MapFiles {
  const featuresDir = `${skillDir}/features/`;
  const indexFile = files.find((file) => file.path === `${featuresDir}README.md`);
  const featureFiles = files
    .filter(
      (file) =>
        file.path.startsWith(featuresDir) &&
        file.path.endsWith(".md") &&
        file.path !== `${featuresDir}README.md`,
    )
    .map((file) => ({
      file: file.path.slice(featuresDir.length),
      text: file.text,
    }));
  return { index: indexFile?.text ?? null, features: featureFiles };
}

register({
  path: ["init"],
  summary: "Write a repo's verify skill: pinned config, SKILL.md and a seeded feature map.",
  options: [
    {
      name: "--repo",
      type: "string",
      default: null,
      description: "Path to the repo root; defaults to the nearest git checkout above cwd",
    },
    {
      name: "--surface",
      type: "string",
      default: null,
      description: "Surface kind to generate for; must be one of the detected surface kinds",
    },
    {
      name: "--model",
      type: "string",
      default: null,
      description: "Model override for launch (provider/id); omitted uses the Haiku high default",
    },
    {
      name: "--thinking",
      type: "string",
      default: null,
      description: "Thinking level override for launch; omitted uses the high default",
    },
    {
      name: "--max-cost",
      type: "number",
      default: null,
      description: "Per-drive cost cap in USD; defaults to 0.5",
    },
    {
      name: "--max-time",
      type: "number",
      default: null,
      description: "Per-drive wall-clock cap in seconds; defaults to 600",
    },
    {
      name: "--force",
      type: "boolean",
      default: false,
      description: "Overwrite the files init writes when the verify skill directory already exists",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description: "Print the files and config init would write; write nothing",
    },
  ],
  examples: [
    "omp-verify init",
    "omp-verify init --dry-run",
    "omp-verify init --surface node-cli --model deepseek/deepseek-v4-flash",
  ],
  async run(args, ctx) {
    const repoArg = typeof args.options["--repo"] === "string" ? args.options["--repo"] : null;
    const repoRoot = resolveRepoRoot(repoArg, ctx.cwd);
    const files = repoFiles(repoRoot);
    const detection = detectRepo(files);
    const primary = requireSurface(repoRoot, detection);
    const surfaceOption =
      typeof args.options["--surface"] === "string" ? args.options["--surface"] : null;
    const detectedMatches = [primary, ...detection.others];
    let surface: SurfaceKind;
    if (surfaceOption === null) {
      surface = primary.kind;
    } else {
      const match = detectedMatches.find((entry) => entry.kind === surfaceOption);
      if (match === undefined) {
        throw new VerifyError(
          "usage",
          `Surface "${surfaceOption}" is not detected in ${repoRoot}; detected kinds: ${detectedMatches.map((entry) => entry.kind).join(", ")}`,
          "omp-verify detect",
        );
      }
      surface = match.kind;
    }
    const chosenRun = runCommandFor(files, surface);
    const model = typeof args.options["--model"] === "string" ? args.options["--model"] : null;
    const thinking =
      typeof args.options["--thinking"] === "string" ? args.options["--thinking"] : null;
    const maxCostUsd =
      typeof args.options["--max-cost"] === "number" ? args.options["--max-cost"] : null;
    if (maxCostUsd !== null && !isPositiveFinite(maxCostUsd)) {
      throw new VerifyError(
        "usage",
        `Option --max-cost requires a positive finite number, got: ${maxCostUsd}`,
        "omp-verify init --help",
      );
    }
    const maxTimeSec =
      typeof args.options["--max-time"] === "number" ? args.options["--max-time"] : null;
    if (maxTimeSec !== null && !isPositiveFinite(maxTimeSec)) {
      throw new VerifyError(
        "usage",
        `Option --max-time requires a positive finite number, got: ${maxTimeSec}`,
        "omp-verify init --help",
      );
    }
    const plan = planInit({
      detection: { ...detection, run: chosenRun },
      surface,
      options: {
        model,
        thinking,
        maxCostUsd,
        maxTimeSec,
        force: args.options["--force"] === true,
      },
      driverVersion: ctx.version,
      existing: files.list(".omp/skills/verify"),
      repoName: basename(repoRoot),
    });
    const dryRun = args.options["--dry-run"] === true;
    const baseData = {
      repoRoot,
      skillDir: plan.skillDir,
      surface,
      config: plan.config,
      files: plan.files.map((file) => ({ path: file.path, action: file.action })),
      features: featureCandidatesForSurface(
        detection.featureCandidates,
        surface,
      ).map((candidate) => candidate.id),
    };
    if (dryRun) {
      const mapCheck = checkFeatureMap(mapFilesFromPlan(plan.skillDir, plan.files));
      const data = {
        ...baseData,
        mapCheck,
        dryRun: true,
        refused: plan.refused,
      };
      if (!mapCheck.ok) {
        throw mapCheckError(repoRoot, plan.skillDir, mapCheck, data);
      }
      return data;
    }
    if (plan.refused) {
      throw new VerifyError(
        "precondition",
        `${plan.skillDir} already exists in ${repoRoot}`,
        "omp-verify map check (keep it) or omp-verify init --force (overwrite the files init writes)",
      );
    }
    applyInitPlan(repoRoot, plan);
    const mapCheck = checkFeatureMap(
      readMapFiles(join(repoRoot, plan.skillDir, "features")),
    );
    const data = { ...baseData, mapCheck };
    if (!mapCheck.ok) {
      throw mapCheckError(repoRoot, plan.skillDir, mapCheck, data);
    }
    return data;
  },
});
