import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { VerifyError } from "../../core/errors.ts";

const GIT_ERROR_FIX = "fix the git error above, then omp-verify maintain run";
const GIT_OUTCOME_FIX = "fix the git error above, then omp-verify maintain outcome";
const GIT_STATUS_ARGS = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
const GIT_HEAD_ARGS = ["rev-parse", "--verify", "HEAD"];
const GIT_INSIDE_ARGS = ["rev-parse", "--is-inside-work-tree"];
const GIT_SYMBOLIC_REF_ARGS = ["symbolic-ref", "--quiet", "HEAD"];
const GIT_UNTRACKED_ARGS = ["ls-files", "--others", "--exclude-standard", "-z"];

export function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

function gitFailure(
  args: string[],
  repoRoot: string,
  result: SpawnSyncReturns<string>,
  fix = GIT_ERROR_FIX,
): VerifyError {
  const command = `git ${args.join(" ")}`;
  let detail: string;
  if (result.error !== undefined) {
    detail = result.error.message;
  } else {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    detail = stderr.length > 0 ? `exit ${String(result.status)}: ${stderr}` : `exit ${String(result.status)}`;
  }
  return new VerifyError(
    "precondition",
    `${command} failed in ${repoRoot} (${detail})`,
    fix,
  );
}

export function gitHead(repoRoot: string): string | null {
  const result = spawnSync("git", GIT_HEAD_ARGS, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.error === undefined && result.status === 0) {
    const head = result.stdout.trim();
    return head.length > 0 ? head : null;
  }
  if (result.error !== undefined) {
    throw gitFailure(GIT_HEAD_ARGS, repoRoot, result);
  }
  const inside = spawnSync("git", GIT_INSIDE_ARGS, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (inside.error !== undefined || inside.status !== 0) {
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    const headFile = join(repoRoot, ".git", "HEAD");
    if (
      result.status === 128 &&
      /not a git repository/i.test(stderr) &&
      !existsSync(headFile)
    ) {
      return null;
    }
    throw gitFailure(GIT_HEAD_ARGS, repoRoot, result);
  }
  const symbolic = spawnSync("git", GIT_SYMBOLIC_REF_ARGS, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (
    symbolic.error === undefined &&
    symbolic.status === 0 &&
    symbolic.stdout.trim().length > 0
  ) {
    return null;
  }
  throw gitFailure(GIT_HEAD_ARGS, repoRoot, result);
}

export function gitChangedSince(
  repoRoot: string,
  base: string,
  excludePrefix: string,
): string[] {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const diffArgs = ["diff", "--name-only", "-z", "--no-renames", base];
  const diff = spawnSync("git", diffArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  });
  if (diff.error !== undefined || diff.status !== 0) {
    throw gitFailure(diffArgs, repoRoot, diff, GIT_OUTCOME_FIX);
  }
  const untracked = spawnSync("git", GIT_UNTRACKED_ARGS, {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  });
  if (untracked.error !== undefined || untracked.status !== 0) {
    throw gitFailure(GIT_UNTRACKED_ARGS, repoRoot, untracked, GIT_OUTCOME_FIX);
  }
  const changed = new Set<string>();
  for (const output of [diff.stdout, untracked.stdout]) {
    for (const token of output.split("\0")) {
      if (token.length === 0 || token.startsWith(excludePrefix)) {
        continue;
      }
      changed.add(token);
    }
  }
  return [...changed].sort();
}

export function gitDirtyPaths(repoRoot: string): string[] {
  const result = spawnSync("git", GIT_STATUS_ARGS, {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.error !== undefined || result.status !== 0) {
    throw gitFailure(GIT_STATUS_ARGS, repoRoot, result);
  }
  const tokens = result.stdout.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) {
      continue;
    }
    if (token.length > 3) {
      paths.push(token.slice(3));
    }
    const x = token[0];
    const y = token[1];
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const original = tokens[index + 1];
      if (original !== undefined && original.length > 0) {
        paths.push(original);
        index += 1;
      }
    }
  }
  return paths;
}
