import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Manifest = Map<string, { size: number; mtimeMs: number; sha256: string }>;

function walk(root: string, dir: string, manifest: Manifest): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, manifest);
      continue;
    }
    const stats = statSync(full);
    if (!stats.isFile()) {
      continue;
    }
    const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
    const key = relative(root, full).split(sep).join("/");
    manifest.set(key, { size: stats.size, mtimeMs: stats.mtimeMs, sha256 });
  }
}

export function snapshot(dir: string): Manifest {
  const manifest: Manifest = new Map();
  walk(dir, dir, manifest);
  return manifest;
}

export function diff(
  before: Manifest,
  after: Manifest,
): { added: string[]; modified: string[]; deleted: string[] } {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [path, afterEntry] of after) {
    const beforeEntry = before.get(path);
    if (beforeEntry === undefined) {
      added.push(path);
    } else if (beforeEntry.sha256 !== afterEntry.sha256 || beforeEntry.size !== afterEntry.size) {
      modified.push(path);
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) {
      deleted.push(path);
    }
  }
  added.sort();
  modified.sort();
  deleted.sort();
  return { added, modified, deleted };
}
