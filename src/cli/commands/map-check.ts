import { resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { checkFeatureMap } from "../../core/feature-map.ts";
import { defaultMapDir, readMapFiles } from "../../drivers/repo/map-files.ts";
import { register } from "../registry.ts";

register({
  path: ["map", "check"],
  summary: "Check a repo's feature map against the feature-map contract.",
  options: [
    {
      name: "--map",
      type: "string",
      default: null,
      description: "Feature map directory; defaults to <config dir>/features",
    },
  ],
  examples: [
    "omp-verify map check",
    "omp-verify map check --map .omp/skills/verify/features",
  ],
  async run(args, ctx) {
    const mapOption =
      typeof args.options["--map"] === "string" ? args.options["--map"] : null;
    let mapDir: string;
    if (mapOption !== null) {
      mapDir = resolve(ctx.cwd, mapOption);
    } else {
      const fromConfig = defaultMapDir(ctx.configPath);
      if (fromConfig === null) {
        throw new VerifyError(
          "precondition",
          `No verify skill found from ${ctx.cwd}`,
          "omp-verify init",
        );
      }
      mapDir = resolve(fromConfig);
    }
    const files = readMapFiles(mapDir);
    const check = checkFeatureMap(files);
    const data = {
      mapDir,
      index: check.index,
      features: check.features,
      ok: check.ok,
    };
    if (!check.ok) {
      let file = "README.md";
      let problem = check.index.problems[0];
      if (problem === undefined) {
        for (const feature of check.features) {
          const first = feature.problems[0];
          if (first !== undefined) {
            file = feature.file;
            problem = first;
            break;
          }
        }
      }
      if (problem !== undefined) {
        const total =
          check.index.problems.length +
          check.features.reduce(
            (sum, feature) => sum + feature.problems.length,
            0,
          );
        throw new VerifyError(
          "check_failed",
          `Feature map ${mapDir} has ${total} problem(s)`,
          `${mapDir}/${file}:${problem.line}: ${problem.message}`,
          data,
        );
      }
    }
    return data;
  },
});
