import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VerifyError } from "../../src/core/errors.ts";
import {
  extensionStatus,
  resolveExtensions,
  type ExtensionSpec,
} from "../../src/drivers/omp/extensions.ts";
import { withTempDir } from "../helpers.ts";

test("Story 7: resolveExtensions orders config then option paths, resolves real paths, dedups and names missing paths", () => {
  withTempDir((dir) => {
    const repo = join(dir, "repo");
    const cwd = join(dir, "caller");
    mkdirSync(join(repo, "tools", "ext-b"), { recursive: true });
    mkdirSync(join(repo, "tools", "real-ext"), { recursive: true });
    mkdirSync(join(cwd, "ext-a"), { recursive: true });
    symlinkSync(join(repo, "tools", "real-ext"), join(cwd, "link-ext"));
    const configPath = join(repo, ".omp", "skills", "verify", "config.json");

    const specs = resolveExtensions({
      options: ["./ext-a", "./link-ext", "../repo/tools/ext-b"],
      cwd,
      config: {
        paths: ["tools/ext-b", "tools/real-ext"],
        repoRoot: repo,
        configPath,
      },
    });
    assert.deepEqual(specs, [
      { path: realpathSync(join(repo, "tools", "ext-b")), source: "config" },
      { path: realpathSync(join(repo, "tools", "real-ext")), source: "config" },
      { path: realpathSync(join(cwd, "ext-a")), source: "option" },
    ]);

    assert.throws(
      () =>
        resolveExtensions({
          options: ["./missing-ext"],
          cwd,
          config: null,
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes("./missing-ext"), error.message);
        assert.ok(error.message.includes("--extension"), error.message);
        assert.equal(
          error.fix,
          "pass an existing extension directory or file to --extension, or edit launch.extensions in .omp/skills/verify/config.json",
        );
        return true;
      },
    );

    assert.throws(
      () =>
        resolveExtensions({
          options: [],
          cwd,
          config: { paths: ["tools/missing-b"], repoRoot: repo, configPath },
        }),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.ok(error.message.includes("tools/missing-b"), error.message);
        assert.ok(error.message.includes(configPath), error.message);
        assert.equal(
          error.fix,
          `pass an existing extension directory or file to --extension, or edit launch.extensions in ${configPath}`,
        );
        return true;
      },
    );
  });
});

test("Story 7: extensionStatus matches file-under-directory and exact paths, keeps others loaded and reports foreign paths", () => {
  withTempDir((dir) => {
    const extA = join(dir, "ext-a");
    const extB = join(dir, "ext-b");
    const extC = join(dir, "ext-c");
    mkdirSync(extA, { recursive: true });
    mkdirSync(extB, { recursive: true });
    mkdirSync(extC, { recursive: true });
    const entryA = join(extA, "index.ts");
    const entryB = join(extB, "main.ts");
    writeFileSync(entryA, "");
    writeFileSync(entryB, "");
    const specs: ExtensionSpec[] = [
      { path: realpathSync(extA), source: "option" },
      { path: realpathSync(entryB), source: "config" },
      { path: realpathSync(extC), source: "option" },
    ];

    const result = extensionStatus(specs, [
      { extensionPath: entryA, error: "boom a" },
      { extensionPath: entryB, error: "boom b" },
      { extensionPath: "/nonexistent/foreign-ext/index.ts", error: "boom foreign" },
    ]);

    assert.deepEqual(result.extensions, [
      { path: realpathSync(extA), source: "option", loaded: false, error: "boom a" },
      { path: realpathSync(entryB), source: "config", loaded: false, error: "boom b" },
      { path: realpathSync(extC), source: "option", loaded: true },
    ]);
    assert.deepEqual(result.unexpected, [
      { extensionPath: "/nonexistent/foreign-ext/index.ts", error: "boom foreign" },
    ]);
  });
});
