import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diff, snapshot } from "../../src/core/file-manifest.ts";
import { withTempDir } from "../helpers.ts";

test("Rule: manifest diff reports added, content-modified and deleted files with relative sorted paths", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "tree");
    mkdirSync(join(root, "nested"), { recursive: true });
    writeFileSync(join(root, "keep.txt"), "same\n");
    writeFileSync(join(root, "mod.txt"), "before\n");
    writeFileSync(join(root, "gone.txt"), "bye\n");

    const before = snapshot(root);

    writeFileSync(join(root, "mod.txt"), "after\n");
    rmSync(join(root, "gone.txt"));
    writeFileSync(join(root, "nested", "z.txt"), "z\n");
    writeFileSync(join(root, "nested", "a.txt"), "a\n");
    const touched = new Date(2020, 0, 2, 3, 4, 5);
    utimesSync(join(root, "keep.txt"), touched, touched);

    const after = snapshot(root);
    const result = diff(before, after);

    assert.deepEqual(result, {
      added: ["nested/a.txt", "nested/z.txt"],
      modified: ["mod.txt"],
      deleted: ["gone.txt"],
    });
  });
});
