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
  notes: [
    "Feature map: a features/README.md index plus one Markdown file per feature; at least one feature file is required (map-empty).",
    "Feature files are named [a-z0-9-]+.md (file-name).",
    "The index links every feature file once by bare file name, such as [Title](feature-id.md) (index-missing).",
    "Every index link names a feature file that exists (index-dead).",
    "The index links no feature file more than once (index-duplicate).",
    "Each feature file starts with an H1 title: # <title> (h1-missing).",
    "Follow the H1 title with a one-line summary before the first H2 (summary-missing).",
    "Exactly four H2 sections in this order: Sub-features, How to get to it (user POV), Driving it with omp-verify, Gotchas (h2-sections).",
    "Every H2 section has content (section-empty).",
    "Sub-features holds at least one `- ` bullet (subfeatures-bullets).",
    "The first top-level bullet under Driving it with omp-verify is `- Preconditions:` with at least one nested `- ` bullet (preconditions-first).",
    "After preconditions, at least one `- Step <n>: <action>` bullet follows (steps-missing).",
    "Steps are `- Step <n>: <action>` with a non-empty action (step-label).",
    "Steps number from 1 in order, with no gaps or duplicates (step-order).",
    "Each step has exactly one nested `- Command:` holding one inline code span starting `omp-verify `, with no shell expansion or operators (step-command).",
    "Command placeholders are only `<run-id>` and `<repo>` (step-placeholder).",
    "Each step has exactly one nested `- Result:` with non-empty text (step-result).",
    "A `Result:` claims only what its command asserts: its exit code, its envelope fields, and the assertions it names.",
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
