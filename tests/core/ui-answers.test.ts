import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { VerifyError } from "../../src/core/errors.ts";
import {
  loadAnswers,
  pickAnswer,
  type UiAnswerEntry,
} from "../../src/drivers/omp/ui-answers.ts";
import { withTempDir } from "../helpers.ts";

test("Story 3: loadAnswers validates entries and names the bad entry index", () => {
  withTempDir((dir) => {
    const validPath = join(dir, "valid-answers.json");
    const validEntries: UiAnswerEntry[] = [
      {
        method: "confirm",
        match: { title: "Proceed" },
        answer: { confirmed: true },
      },
      { method: "input", answer: { value: "next" } },
    ];
    writeFileSync(validPath, JSON.stringify(validEntries));
    assert.deepEqual(loadAnswers(validPath), validEntries);

    const badPath = join(dir, "bad-answers.json");
    writeFileSync(
      badPath,
      JSON.stringify([
        { method: "confirm", answer: { confirmed: true } },
        { method: "select", match: { title: 42 }, answer: { value: "x" } },
      ]),
    );
    assert.throws(
      () => loadAnswers(badPath),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.ok(
          error.message.includes("1"),
          `message must name bad entry index: ${error.message}`,
        );
        return true;
      },
    );
  });
});

test("Story 3: loadAnswers accepts only one RPC answer field per entry", () => {
  withTempDir((dir) => {
    const validEntries: UiAnswerEntry[] = [
      { method: "select", answer: { value: "a" } },
      { method: "confirm", answer: { confirmed: true } },
      { method: "select", answer: { cancelled: true } },
      { method: "form", answer: { answers: {} } },
      { method: "ask", answer: { data: {} } },
    ];
    const validPath = join(dir, "valid-shapes.json");
    writeFileSync(validPath, JSON.stringify(validEntries));
    assert.deepEqual(loadAnswers(validPath), validEntries);

    const invalidAnswers: unknown[] = [
      {},
      { value: "a", confirmed: true },
      { cancelled: false },
      { title: "x" },
    ];
    for (const [caseIndex, answer] of invalidAnswers.entries()) {
      const path = join(dir, `bad-shape-${caseIndex}.json`);
      writeFileSync(
        path,
        JSON.stringify([
          { method: "confirm", answer: { confirmed: true } },
          { method: "input", answer },
        ]),
      );
      assert.throws(
        () => loadAnswers(path),
        (error: unknown) => {
          assert.ok(error instanceof VerifyError);
          assert.equal(error.code, "usage");
          assert.ok(
            error.message.includes("index 1"),
            `message must name bad entry index: ${error.message}`,
          );
          return true;
        },
      );
    }
  });
});

test("Story 3: pickAnswer selects first unused entry with matching method and match substrings", () => {
  const entries: UiAnswerEntry[] = [
    {
      method: "confirm",
      match: { title: "Proceed", message: "check" },
      answer: { confirmed: true },
    },
    {
      method: "confirm",
      match: { title: "Proceed" },
      answer: { confirmed: false },
    },
    { method: "select", answer: { value: "a" } },
  ];
  const request: Record<string, unknown> = {
    type: "extension_ui_request",
    id: "ui-1",
    method: "confirm",
    title: "Proceed with check?",
    message: "Run the check now?",
  };
  assert.deepEqual(pickAnswer(entries, new Set(), request), {
    index: 0,
    answer: { confirmed: true },
  });
  assert.deepEqual(pickAnswer(entries, new Set([0]), request), {
    index: 1,
    answer: { confirmed: false },
  });
  assert.equal(pickAnswer(entries, new Set(), { ...request, method: "input" }), null);
  assert.equal(pickAnswer(entries, new Set(), { ...request, title: "Cancel?" }), null);
});
