import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// `src/core/` is host-free (AGENTS.md). These are the known exceptions at the
// time the ratchet landed; each count may only fall. When you remove host
// access from a core file, lower or delete its entry here in the same commit.
const FS_IMPORT_BASELINE: Record<string, number> = {
  "cleanup-plan.ts": 1,
  "config.ts": 1,
  "evidence.ts": 1,
  "file-manifest.ts": 1,
  "run-store.ts": 1,
};

const PROCESS_ENV_BASELINE: Record<string, number> = {
  "run-store.ts": 1,
};

const CORE_DIR = fileURLToPath(new URL("../../src/core/", import.meta.url));

// Static imports, re-exports, dynamic import() and require() of fs in any spelling.
const FS_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?:node:)?fs(?:\/promises)?["']/gm;
const PROCESS_ENV = /\bprocess\s*(?:\.\s*env\b|\[\s*["']env["']\s*\])/g;

function coreSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return coreSources(path);
    }
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

function countPerFile(pattern: RegExp): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const path of coreSources(CORE_DIR)) {
    const hits = readFileSync(path, "utf8").match(pattern)?.length ?? 0;
    if (hits > 0) {
      counts[relative(CORE_DIR, path)] = hits;
    }
  }
  return counts;
}

test("Rule: src/core/ gains no node:fs imports beyond the ratchet baseline", () => {
  assert.deepEqual(
    countPerFile(FS_IMPORT),
    FS_IMPORT_BASELINE,
    "fs imports in src/core/ changed: move host access to src/drivers/, or lower FS_IMPORT_BASELINE after removing one",
  );
});

test("Rule: src/core/ gains no process.env reads beyond the ratchet baseline", () => {
  assert.deepEqual(
    countPerFile(PROCESS_ENV),
    PROCESS_ENV_BASELINE,
    "process.env reads in src/core/ changed: pass env in from the caller, or lower PROCESS_ENV_BASELINE after removing one",
  );
});
