import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import type { MapFiles } from "../../core/feature-map.ts";

export function readMapFiles(mapDir: string): MapFiles {
  if (!existsSync(mapDir) || !statSync(mapDir).isDirectory()) {
    throw new VerifyError(
      "precondition",
      `Feature map directory ${mapDir} is missing`,
      "omp-verify init --force",
    );
  }
  const indexPath = join(mapDir, "README.md");
  if (!existsSync(indexPath)) {
    throw new VerifyError(
      "precondition",
      `Feature map index ${indexPath} is missing`,
      "omp-verify init --force",
    );
  }
  const index = readFileSync(indexPath, "utf8");
  const features = readdirSync(mapDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md",
    )
    .map((entry) => ({
      file: entry.name,
      text: readFileSync(join(mapDir, entry.name), "utf8"),
    }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { index, features };
}

export function defaultMapDir(configPath: string | null): string | null {
  if (configPath === null) {
    return null;
  }
  return join(dirname(configPath), "features");
}
