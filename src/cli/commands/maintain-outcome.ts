import { resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import {
  currentMarks,
  decideOutcome,
  latestDrive,
  renderPrBody,
  type Mark,
  type OutcomeDecision,
} from "../../core/maintain.ts";
import { repoRootFor } from "../../drivers/repo/feature-driver.ts";
import { gitAvailable, gitChangedSince } from "../../drivers/repo/git.ts";
import {
  collectCurrentMap,
  readReport,
  skillFileHashes,
  updateReport,
  type CurrentMaintainFeature,
} from "../../drivers/repo/maintain-store.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import { register } from "../registry.ts";

register({
  path: ["maintain", "outcome"],
  summary: "Decide one maintain outcome from the pass report, current map and git: clean, changed, or blocked",
  options: [
    {
      name: "--pass",
      type: "string",
      default: null,
      description: "Maintain pass id to decide the outcome for",
    },
  ],
  examples: [
    "omp-verify maintain outcome --pass mv-20260101000000-abcdef",
  ],
  notes: [
    "Outcomes clean and changed exit 0; blocked exits 1 (check_failed) with the full data in error.context.",
    "Reasons are listed in order: doctor, regression, regression-map-edited, product-code, not-driven, stale-drive, unresolved, drift-unnoted, map-check.",
    "pr is set only for changed; every outcome writes report.outcome.",
  ],
  async run(args, ctx) {
    const passOption =
      typeof args.options["--pass"] === "string" && args.options["--pass"].length > 0
        ? args.options["--pass"]
        : null;
    if (passOption === null) {
      throw new VerifyError(
        "usage",
        "maintain outcome requires --pass <passId>",
        "omp-verify maintain outcome --help",
      );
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
    if (!gitAvailable()) {
      throw new VerifyError(
        "precondition",
        "git is required for maintain outcome but was not found on PATH",
        `install git or put it on PATH, then omp-verify maintain outcome --pass ${passOption}`,
      );
    }
    const box: {
      decision: OutcomeDecision | null;
      currentFeatures: CurrentMaintainFeature[];
      productChanges: string[];
    } = { decision: null, currentFeatures: [], productChanges: [] };
    const updated = updateReport(ctx.env, passOption, (current) => {
      if (resolve(current.repoRoot) !== resolve(repoRoot)) {
        throw new VerifyError(
          "precondition",
          `Maintain pass ${passOption} belongs to repo ${current.repoRoot}, not ${repoRoot}`,
          "omp-verify maintain run",
        );
      }
      let productChanges: string[];
      try {
        productChanges = gitChangedSince(
          repoRoot,
          current.base.head,
          ".omp/skills/verify/",
        );
      } catch (error) {
        if (error instanceof VerifyError) {
          throw new VerifyError(
            error.code,
            error.message,
            `fix the git error above, then omp-verify maintain outcome --pass ${passOption}`,
          );
        }
        throw error;
      }
      const { currentFeatures, configSha256, mapCheckOk } = collectCurrentMap(
        configPath,
        mapDir,
        readMapFiles(mapDir),
      );
      const skillFiles = skillFileHashes(repoRoot);
      const decision = decideOutcome({
        report: current,
        currentFeatures,
        configSha256,
        skillFiles,
        productChanges,
        mapCheckOk,
      });
      box.decision = decision;
      box.currentFeatures = currentFeatures;
      box.productChanges = productChanges;
      return {
        ...current,
        outcome: {
          at: new Date().toISOString(),
          outcome: decision.outcome,
          reasons: decision.reasons,
        },
      };
    });
    const decision = box.decision;
    if (decision === null) {
      throw new VerifyError(
        "precondition",
        `Maintain outcome for pass ${passOption} was not decided`,
        "omp-verify maintain run",
      );
    }
    const currentFeatures = box.currentFeatures;
    const productChanges = box.productChanges;
    const features = currentFeatures.map((feature) => {
      const latest = latestDrive(updated, feature.id);
      const marks = currentMarks(updated, feature.id);
      const mark: Mark | null = marks.length === 0 ? null : (marks[marks.length - 1] ?? null);
      return {
        id: feature.id,
        ok: latest === null ? null : latest.ok,
        runIds: latest === null ? [] : [...latest.runIds],
        evidenceDirs: latest === null ? [] : [...latest.evidenceDirs],
        mark,
      };
    });
    const data = {
      passId: passOption,
      outcome: decision.outcome,
      reasons: decision.reasons,
      skillChanges: decision.skillChanges,
      productChanges,
      drift: decision.drift,
      regressions: decision.regressions,
      verifiedUnreachable: decision.verifiedUnreachable,
      features,
      pr:
        decision.outcome === "changed"
          ? {
              title: `verify skill: maintain pass ${passOption}`,
              body: renderPrBody(updated, decision),
            }
          : null,
    };
    if (decision.outcome === "blocked") {
      const first = decision.reasons[0]?.message ?? "blocked";
      throw new VerifyError(
        "check_failed",
        `Maintain pass ${passOption} blocked: ${first}`,
        `omp-verify maintain outcome --pass ${passOption}`,
        data,
      );
    }
    return data;
  },
});
