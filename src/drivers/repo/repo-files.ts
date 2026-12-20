import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { RepoFiles } from "../../core/detect.ts";

const SKIPPED_DIRS: Record<string, true> = {
  ".git": true,
  node_modules: true,
  dist: true,
};

export function repoFiles(root: string): RepoFiles {
  const toRepoRelative = (abs: string): string =>
    relative(root, abs).split(sep).join("/");

  const list = (relDir: string): string[] => {
    let baseRel = relDir.replaceAll("\\", "/");
    if (baseRel === ".") {
      baseRel = "";
    }
    while (baseRel.startsWith("./")) {
      baseRel = baseRel.slice(2);
    }
    baseRel = baseRel.replace(/\/+$/, "");
    const baseAbs = baseRel === "" ? root : join(root, baseRel);
    if (!existsSync(baseAbs)) {
      return [];
    }
    const found: string[] = [];
    const walk = (dirAbs: string): void => {
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dirAbs, entry.name);
        if (entry.isDirectory()) {
          if (SKIPPED_DIRS[entry.name] === true) {
            continue;
          }
          walk(full);
        } else if (entry.isFile()) {
          found.push(toRepoRelative(full));
        }
      }
    };
    walk(baseAbs);
    return found.sort();
  };

  return {
    read(rel: string): string | null {
      try {
        return readFileSync(join(root, rel), "utf8");
      } catch {
        return null;
      }
    },
    exists(rel: string): boolean {
      return existsSync(join(root, rel));
    },
    list,
  };
}
