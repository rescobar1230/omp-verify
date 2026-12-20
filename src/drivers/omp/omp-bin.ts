import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOmpBin(option: string | null, env: NodeJS.ProcessEnv): string {
  const configured = env.OMP_VERIFY_OMP_BIN;
  const explicit =
    option !== null && option.length > 0
      ? option
      : configured !== undefined && configured.length > 0
        ? configured
        : null;
  if (explicit !== null) {
    const path = isAbsolute(explicit) ? explicit : resolve(explicit);
    if (!isExecutableFile(path)) {
      throw new VerifyError(
        "precondition",
        `omp binary not found or not executable: ${path}`,
        "pass --omp-bin <path> or install omp",
      );
    }
    return path;
  }
  const pathValue = env.PATH ?? "";
  const searched: string[] = [];
  for (const dir of pathValue.split(delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = join(dir, "omp");
    searched.push(candidate);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  const list = searched.length > 0 ? searched.join(delimiter) : "PATH is empty";
  throw new VerifyError(
    "precondition",
    `omp binary not found on PATH: ${list}`,
    "pass --omp-bin <path> or install omp",
  );
}
