import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyError } from "../../src/core/errors.ts";
import { selectModel } from "../../src/drivers/omp/model-select.ts";

const CTX = {
  profileName: "omp-verify-ov-1",
  configPath: "/repo/.omp/skills/verify/config.json",
};

test("Story 2: default selection prefers an anthropic Haiku model over other providers", () => {
  const choice = selectModel(
    [
      { provider: "deepseek", id: "deepseek-haiku-9" },
      { provider: "anthropic", id: "claude-haiku-4-5" },
      { provider: "anthropic", id: "claude-sonnet-4-5" },
    ],
    { model: null, modelSource: null, thinking: "high" },
    CTX,
  );
  assert.deepEqual(choice, {
    provider: "anthropic",
    id: "claude-haiku-4-5",
    thinkingLevel: "high",
    source: "default",
  });
});

test("Story 2: default selection picks the greatest anthropic Haiku id by string order", () => {
  const choice = selectModel(
    [
      { provider: "anthropic", id: "claude-haiku-4-5" },
      { provider: "anthropic", id: "claude-haiku-4-9" },
      { provider: "anthropic", id: "claude-haiku-4-7" },
    ],
    { model: null, modelSource: null, thinking: "high" },
    CTX,
  );
  assert.deepEqual(choice, {
    provider: "anthropic",
    id: "claude-haiku-4-9",
    thinkingLevel: "high",
    source: "default",
  });
});

test("Story 2: default selection matches haiku case-insensitively", () => {
  const choice = selectModel(
    [
      { provider: "anthropic", id: "claude-sonnet-4-5" },
      { provider: "anthropic", id: "claude-HAIKU-4-5" },
    ],
    { model: null, modelSource: null, thinking: "high" },
    CTX,
  );
  assert.equal(choice.provider, "anthropic");
  assert.equal(choice.id, "claude-HAIKU-4-5");
});

test("Story 2: an override not listed by omp is refused with the listed models", () => {
  const listed = [
    { provider: "anthropic", id: "claude-haiku-4-5" },
    { provider: "deepseek", id: "deepseek-v4-flash" },
  ];
  for (const model of ["deepseek/missing", "no-slash"]) {
    assert.throws(
      () =>
        selectModel(
          listed,
          { model, modelSource: "option", thinking: "high" },
          CTX,
        ),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "precondition");
        assert.equal(
          error.message,
          `Model ${model} is not listed by omp (listed: anthropic/claude-haiku-4-5, deepseek/deepseek-v4-flash)`,
        );
        assert.equal(error.fix, "pick one of the listed models in --model or launch.model");
        return true;
      },
    );
  }
});

test("Story 2: no Haiku model names the profile, listed models and config fix", () => {
  const listed = [
    { provider: "anthropic", id: "claude-sonnet-4-5" },
    { provider: "deepseek", id: "deepseek-v4-flash" },
  ];
  assert.throws(
    () =>
      selectModel(
        listed,
        { model: null, modelSource: null, thinking: "high" },
        CTX,
      ),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "precondition");
      assert.equal(
        error.message,
        "No Claude Haiku model is listed for profile omp-verify-ov-1 (listed: anthropic/claude-sonnet-4-5, deepseek/deepseek-v4-flash)",
      );
      assert.equal(
        error.fix,
        "omp --profile omp-verify-ov-1 login, or set launch.model in /repo/.omp/skills/verify/config.json",
      );
      return true;
    },
  );
  assert.throws(
    () =>
      selectModel(
        [],
        { model: null, modelSource: null, thinking: "high" },
        { profileName: "omp-verify-ov-2", configPath: null },
      ),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(
        error.message,
        "No Claude Haiku model is listed for profile omp-verify-ov-2 (listed: none)",
      );
      assert.equal(
        error.fix,
        "omp --profile omp-verify-ov-2 login, or set launch.model in .omp/skills/verify/config.json",
      );
      return true;
    },
  );
});
