import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkPin, findConfig, type RepoConfig } from "../../src/core/config.ts";
import { VerifyError } from "../../src/core/errors.ts";
import { makeTempGitRepo, withTempDir, writeConfig } from "../helpers.ts";

test("Story 23: findConfig walks up to the git root and stops there", () => {
  withTempDir((dir) => {
    const outer = join(dir, "outer");
    mkdirSync(outer, { recursive: true });
    writeConfig(outer, { driver: { name: "omp-verify", version: "0.1.0" } });
    const repo = makeTempGitRepo(join(outer, "repo"));
    const nested = join(repo, "a", "b");
    mkdirSync(nested, { recursive: true });

    assert.equal(findConfig(nested), null);

    const repoConfig = writeConfig(repo, {
      driver: { name: "omp-verify", version: "0.1.0" },
    });
    assert.equal(findConfig(nested), repoConfig);
  });
});

test("Story 23: findConfig returns the explicit config path when given", () => {
  withTempDir((dir) => {
    const repo = makeTempGitRepo(join(dir, "repo"));
    const nested = join(repo, "nested");
    mkdirSync(nested, { recursive: true });
    writeConfig(repo, { driver: { name: "omp-verify", version: "0.1.0" } });

    const customDir = join(dir, "custom");
    mkdirSync(customDir, { recursive: true });
    const explicitPath = join(customDir, "config.json");
    writeFileSync(explicitPath, "{}");

    assert.equal(findConfig(nested, explicitPath), explicitPath);
    assert.equal(
      findConfig(nested, relative(nested, explicitPath)),
      resolve(nested, relative(nested, explicitPath)),
    );
  });
});

test("Story 23: checkPin accepts equal versions and refuses differing versions", () => {
  const equal: RepoConfig = {
    driver: { name: "omp-verify", version: "0.1.0" },
  };
  assert.doesNotThrow(() =>
    checkPin(equal, "0.1.0", "/repo/.omp/skills/verify/config.json"),
  );

  const differing: RepoConfig = {
    driver: { name: "omp-verify", version: "0.0.9" },
  };
  const configPath = "/repo/.omp/skills/verify/config.json";
  assert.throws(
    () => checkPin(differing, "0.1.0", configPath),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "precondition");
      assert.equal(
        error.message,
        "config pins 0.0.9, driver is 0.1.0",
      );
      assert.ok(error.fix.includes("npm install -g omp-verify@0.0.9"));
      assert.ok(error.fix.includes(configPath));
      return true;
    },
  );
});
