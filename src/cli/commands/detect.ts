import { statSync } from "node:fs";
import { resolve } from "node:path";
import { gitRootFor } from "../../core/config.ts";
import { detectRepo, type Detection, type SurfaceMatch } from "../../core/detect.ts";
import { VerifyError } from "../../core/errors.ts";
import { repoFiles } from "../../drivers/repo/repo-files.ts";
import { register } from "../registry.ts";

export function resolveRepoRoot(repoArg: string | null, cwd: string): string {
  if (repoArg !== null) {
    const root = resolve(cwd, repoArg);
    let stat;
    try {
      stat = statSync(root);
    } catch {
      throw new VerifyError(
        "precondition",
        `Repo path does not exist: ${root}`,
        "omp-verify detect --repo <path to a git checkout>",
      );
    }
    if (!stat.isDirectory()) {
      throw new VerifyError(
        "precondition",
        `Repo path is not a directory: ${root}`,
        "omp-verify detect --repo <path to a git checkout>",
      );
    }
    return root;
  }
  const root = gitRootFor(resolve(cwd));
  if (root === null) {
    throw new VerifyError(
      "precondition",
      `Not inside a git checkout: ${cwd}`,
      "omp-verify detect --repo <path to a git checkout>",
    );
  }
  return root;
}

export function requireSurface(repoRoot: string, detection: Detection): SurfaceMatch {
  if (detection.surface === null) {
    throw new VerifyError(
      "precondition",
      `No surface marker found in ${repoRoot}: checked omp-extension (package.json omp.extensions or pi.extensions), omp-skill (SKILL.md or package.json omp.skills or pi.skills), node-cli (package.json bin), python-cli (pyproject.toml [project.scripts])`,
      "add a surface marker (package.json omp.extensions or pi.extensions, a SKILL.md, package.json bin, or pyproject.toml [project.scripts]), then run omp-verify detect",
      {
        harnesses: detection.harnesses,
        featureCandidates: detection.featureCandidates,
      },
    );
  }
  return detection.surface;
}

register({
  path: ["detect"],
  summary: "Inspect a repo and report its surface, run command, harnesses and feature candidates.",
  options: [
    {
      name: "--repo",
      type: "string",
      default: null,
      description: "Path to the repo root; defaults to the nearest git checkout above cwd",
    },
  ],
  examples: [
    "omp-verify detect",
    "omp-verify detect --repo ../my-repo",
  ],
  async run(args, ctx) {
    const repoArg = typeof args.options["--repo"] === "string" ? args.options["--repo"] : null;
    const repoRoot = resolveRepoRoot(repoArg, ctx.cwd);
    const detection = detectRepo(repoFiles(repoRoot));
    requireSurface(repoRoot, detection);
    return { repoRoot, ...detection };
  },
});
