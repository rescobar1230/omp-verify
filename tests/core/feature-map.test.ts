import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkFeatureMap, parseFeatureFile, splitCommand } from "../../src/core/feature-map.ts";
import {
  VALID_FAREWELL_CLI,
  VALID_GREETING_CLI,
  VALID_MAP,
  VALID_README,
} from "../fixtures/maps.ts";

const ENV_KEYS = ["OMP_VERIFY_HOME", "OMP_VERIFY_PROFILES_DIR"] as const;
const previousEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of ENV_KEYS) {
    previousEnv[key] = process.env[key];
    process.env[key] = mkdtempSync(join(tmpdir(), `omp-verify-${key.toLowerCase()}-`));
  }
});

after(() => {
  for (const key of ENV_KEYS) {
    const previous = previousEnv[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
});

test("Story 18: splitCommand separates words and keeps single-quoted text literally", () => {
  const result = splitCommand("omp-verify cli run -- --flag 'two  words $HOME'");
  assert.deepEqual(result, {
    ok: true,
    argv: ["omp-verify", "cli", "run", "--", "--flag", "two  words $HOME"],
  });
});

test("Story 18: splitCommand keeps double-quoted text with \\\" and \\\\ escapes", () => {
  const result = splitCommand('omp-verify echo "say \\"hi\\" \\\\ done"');
  assert.deepEqual(result, {
    ok: true,
    argv: ["omp-verify", "echo", 'say "hi" \\ done'],
  });
});

test("Story 18: splitCommand refuses unclosed quotes naming the quote", () => {
  const single = splitCommand("omp-verify echo 'open");
  assert.equal(single.ok, false);
  if (!single.ok) {
    assert.ok(single.message.includes("'"), single.message);
  }
  const double = splitCommand('omp-verify echo "open');
  assert.equal(double.ok, false);
  if (!double.ok) {
    assert.ok(double.message.includes('"'), double.message);
  }
});

test("Story 18: splitCommand refuses unquoted expansion and control characters", () => {
  for (const character of ["$", "`", "|", ";", "&", "<", ">"]) {
    const command =
      character === "<" || character === ">"
        ? `omp-verify echo ${character}`
        : `omp-verify echo a${character}b`;
    const result = splitCommand(command);
    assert.equal(result.ok, false, `expected refusal for ${character}`);
    if (!result.ok) {
      assert.ok(result.message.includes(character), result.message);
    }
  }
});

test("Story 18: splitCommand accepts <run-id> and <repo> placeholders anywhere in an unquoted word", () => {
  const result = splitCommand("omp-verify cli run -- <repo>/bin/x.js <run-id>");
  assert.deepEqual(result, {
    ok: true,
    argv: ["omp-verify", "cli", "run", "--", "<repo>/bin/x.js", "<run-id>"],
  });
});

test("Story 18: splitCommand refuses any other unquoted placeholder naming it", () => {
  const result = splitCommand("omp-verify cli run -- <unknown>");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.message.includes("<unknown>"), result.message);
  }
});

test("Story 18: parseFeatureFile flags a missing H1 on line 1", () => {
  const text = `Feature title

A summary.

## Sub-features

- one

## How to get to it (user POV)

text

## Driving it with omp-verify

- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas

- none
`;
  const feature = parseFeatureFile("no-h1.md", text);
  assert.equal(feature.title, null);
  assert.deepEqual(feature.problems, [
    { rule: "h1-missing", line: 1, message: feature.problems[0]?.message },
  ]);
  assert.ok(feature.problems[0]?.message.includes("H1"));
});

test("Story 18: parseFeatureFile flags a missing summary between the H1 and the first H2", () => {
  const text = VALID_GREETING_CLI.replace("Prints a greeting for a user name.\n\n", "");
  const feature = parseFeatureFile("greeting-cli.md", text);
  assert.equal(feature.summary, null);
  assert.deepEqual(feature.problems, [
    { rule: "summary-missing", line: 2, message: feature.problems[0]?.message },
  ]);
});

test("Story 18: parseFeatureFile flags missing, out-of-order and extra H2 sections naming expected and found", () => {
  const missingGotchas = VALID_GREETING_CLI.replace("\n## Gotchas\n\n- None.\n", "\n");
  const missing = parseFeatureFile("greeting-cli.md", missingGotchas);
  assert.equal(missing.problems.length, 1);
  assert.equal(missing.problems[0]?.rule, "h2-sections");
  assert.equal(missing.problems[0]?.line, 1);
  assert.ok(missing.problems[0]?.message.includes("Expected"));
  assert.ok(missing.problems[0]?.message.includes("found"));
  assert.ok(missing.problems[0]?.message.includes("Gotchas"));

  const outOfOrderText = `# Order Test
Summary line.

## Gotchas
- none

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do it
  - Command: \`omp-verify version\`
  - Result: ok
`;
  const outOfOrder = parseFeatureFile("order-test.md", outOfOrderText);
  assert.equal(outOfOrder.problems.length, 1);
  assert.equal(outOfOrder.problems[0]?.rule, "h2-sections");
  assert.equal(outOfOrder.problems[0]?.line, 4);

  const extraText = `# Extra Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do it
  - Command: \`omp-verify version\`
  - Result: ok

## Extra
- noise

## Gotchas
- none
`;
  const extra = parseFeatureFile("extra-test.md", extraText);
  assert.equal(extra.problems.length, 1);
  assert.equal(extra.problems[0]?.rule, "h2-sections");
  assert.equal(extra.problems[0]?.line, 17);
  assert.ok(extra.problems[0]?.message.includes("Extra"));
  assert.ok(extra.problems[0]?.message.includes("Gotchas"));
});

test("Story 18: parseFeatureFile flags an empty H2 section naming it", () => {
  const text = VALID_GREETING_CLI.replace("## Gotchas\n\n- None.\n", "## Gotchas\n\n\n");
  const feature = parseFeatureFile("greeting-cli.md", text);
  assert.equal(feature.problems.length, 1);
  assert.equal(feature.problems[0]?.rule, "section-empty");
  assert.equal(feature.problems[0]?.line, 24);
  assert.ok(feature.problems[0]?.message.includes("Gotchas"));
});

test("Story 18: parseFeatureFile ignores H2 headings and bullets inside fenced code blocks", () => {
  const text = VALID_GREETING_CLI.replace(
    "## Gotchas\n\n- None.\n",
    "## Gotchas\n\n- None.\n\n```md\n## Extra\n- not a section\n```\n",
  );
  const feature = parseFeatureFile("greeting-cli.md", text);
  assert.deepEqual(feature.problems, []);
  assert.ok(feature.sections.Gotchas?.body.includes("## Extra"));

  const tildeText = VALID_GREETING_CLI.replace(
    "## Gotchas\n\n- None.\n",
    "## Gotchas\n\n- None.\n\n~~~md\n## Extra\n- not a section\n~~~\n",
  );
  const tildeFeature = parseFeatureFile("greeting-cli.md", tildeText);
  assert.deepEqual(tildeFeature.problems, []);
  assert.ok(tildeFeature.sections.Gotchas?.body.includes("## Extra"));
});

test("Story 18: parseFeatureFile returns the valid sample steps, args and line numbers in order", () => {
  const feature = parseFeatureFile("greeting-cli.md", VALID_GREETING_CLI);
  assert.deepEqual(feature.problems, []);
  assert.equal(feature.title, "Greeting CLI");
  assert.equal(feature.summary, "Prints a greeting for a user name.");
  assert.deepEqual(feature.preconditions, ["A scratch directory is available"]);
  assert.deepEqual(feature.steps, [
    {
      n: 1,
      action: "Create a scratch run",
      command: "omp-verify cli run -- <repo>/bin/greet.js ada",
      argv: ["omp-verify", "cli", "run", "--", "<repo>/bin/greet.js", "ada"],
      result: "Prints Hello, ada.",
      line: 17,
    },
    {
      n: 2,
      action: "Read the evidence",
      command: "omp-verify evidence --run <run-id>",
      argv: ["omp-verify", "evidence", "--run", "<run-id>"],
      result: "Shows passed true.",
      line: 20,
    },
  ]);
});

test("Story 18: parseFeatureFile flags Sub-features without a dash bullet and treats * as not a bullet", () => {
  const text = VALID_GREETING_CLI.replace("- greet a user", "* greet a user");
  const feature = parseFeatureFile("greeting-cli.md", text);
  assert.equal(feature.problems.length, 1);
  assert.equal(feature.problems[0]?.rule, "subfeatures-bullets");
  assert.equal(feature.problems[0]?.line, 5);
  assert.equal(feature.problems[0]?.message.includes("Sub-features"), true);
});

test("Story 18: parseFeatureFile requires Preconditions as the first top-level bullet with a nested bullet", () => {
  const stepFirst = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Step 1: First
  - Command: \`omp-verify version\`
  - Result: ok

- Step 2: Second
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas
- none
`;
  const first = parseFeatureFile("drive-test.md", stepFirst);
  assert.deepEqual(
    first.problems.map((problem) => [problem.rule, problem.line]),
    [["preconditions-first", 11]],
  );

  const emptyPreconditions = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
- Step 1: First
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas
- none
`;
  const empty = parseFeatureFile("drive-test.md", emptyPreconditions);
  assert.deepEqual(
    empty.problems.map((problem) => [problem.rule, problem.line]),
    [["preconditions-first", 11]],
  );
});

test("Story 18: parseFeatureFile flags a Driving section with no steps", () => {
  const text = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x

## Gotchas
- none
`;
  const feature = parseFeatureFile("drive-test.md", text);
  assert.deepEqual(
    feature.problems.map((problem) => [problem.rule, problem.line]),
    [["steps-missing", 10]],
  );
});

test("Story 18: parseFeatureFile flags a later top-level bullet that is not a valid Step label", () => {
  const text = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`
  - Result: ok
- Do the thing
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas
- none
`;
  const feature = parseFeatureFile("drive-test.md", text);
  assert.deepEqual(
    feature.problems.map((problem) => [problem.rule, problem.line]),
    [["step-label", 16]],
  );
});

test("Story 18: parseFeatureFile flags steps whose numbers are not 1, 2 in order", () => {
  const text = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`
  - Result: ok
- Step 3: Next
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas
- none
`;
  const feature = parseFeatureFile("drive-test.md", text);
  assert.deepEqual(
    feature.problems.map((problem) => [problem.rule, problem.line]),
    [["step-order", 16]],
  );
});

test("Story 18: parseFeatureFile requires one Command bullet with a single omp-verify code span per step", () => {
  const missing = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Result: ok

## Gotchas
- none
`;
  assert.deepEqual(
    parseFeatureFile("drive-test.md", missing).problems.map((p) => [p.rule, p.line]),
    [["step-command", 13]],
  );

  const wrongPrefix = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`node run.js\`
  - Result: ok

## Gotchas
- none
`;
  const prefixFeature = parseFeatureFile("drive-test.md", wrongPrefix);
  assert.deepEqual(
    prefixFeature.problems.map((p) => [p.rule, p.line]),
    [["step-command", 14]],
  );
  assert.ok(prefixFeature.problems[0]?.message.includes("omp-verify "));

  const duplicate = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`
  - Command: \`omp-verify version\`
  - Result: ok

## Gotchas
- none
`;
  assert.deepEqual(
    parseFeatureFile("drive-test.md", duplicate).problems.map((p) => [p.rule, p.line]),
    [["step-command", 15]],
  );
});

test("Story 18: parseFeatureFile flags forbidden command characters and unknown placeholders on the Command line", () => {
  const badChar = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify run $HOME\`
  - Result: ok

## Gotchas
- none
`;
  const charFeature = parseFeatureFile("drive-test.md", badChar);
  assert.deepEqual(
    charFeature.problems.map((p) => [p.rule, p.line]),
    [["step-command", 14]],
  );
  assert.ok(charFeature.problems[0]?.message.includes("$"));

  const placeholder = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify run <other>\`
  - Result: ok

## Gotchas
- none
`;
  const placeholderFeature = parseFeatureFile("drive-test.md", placeholder);
  assert.deepEqual(
    placeholderFeature.problems.map((p) => [p.rule, p.line]),
    [["step-placeholder", 14]],
  );
  assert.ok(placeholderFeature.problems[0]?.message.includes("<other>"));
});

test("Story 18: parseFeatureFile requires one non-empty Result bullet per step", () => {
  const missing = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`

## Gotchas
- none
`;
  assert.deepEqual(
    parseFeatureFile("drive-test.md", missing).problems.map((p) => [p.rule, p.line]),
    [["step-result", 13]],
  );

  const duplicate = `# Drive Test
Summary.

## Sub-features
- one

## How to get to it (user POV)
text

## Driving it with omp-verify
- Preconditions:
  - x
- Step 1: Do
  - Command: \`omp-verify version\`
  - Result: ok
  - Result: again

## Gotchas
- none
`;
  assert.deepEqual(
    parseFeatureFile("drive-test.md", duplicate).problems.map((p) => [p.rule, p.line]),
    [["step-result", 16]],
  );
});

test("Story 18: parseFeatureFile flags a file name that is not lower-case [a-z0-9-]+", () => {
  const feature = parseFeatureFile("Bad_Name.md", VALID_GREETING_CLI);
  assert.equal(feature.id, "Bad_Name");
  assert.deepEqual(
    feature.problems.map((p) => [p.rule, p.line]),
    [["file-name", 1]],
  );
});

test("Story 18: checkFeatureMap accepts the valid sample map with features sorted by file", () => {
  const check = checkFeatureMap({
    index: VALID_MAP["README.md"] ?? null,
    features: [
      { file: "greeting-cli.md", text: VALID_GREETING_CLI },
      { file: "farewell-cli.md", text: VALID_FAREWELL_CLI },
    ],
  });
  assert.equal(check.index.ok, true);
  assert.deepEqual(check.index.problems, []);
  assert.deepEqual(
    check.features.map((feature) => feature.file),
    ["farewell-cli.md", "greeting-cli.md"],
  );
  assert.deepEqual(
    check.features.map((feature) => [feature.id, feature.title, feature.ok]),
    [
      ["farewell-cli", "Farewell CLI", true],
      ["greeting-cli", "Greeting CLI", true],
    ],
  );
  assert.equal(check.ok, true);
});

test("Story 18: checkFeatureMap flags an empty map with map-empty on the index", () => {
  const check = checkFeatureMap({ index: "# Features\n", features: [] });
  assert.equal(check.index.ok, false);
  assert.deepEqual(
    check.index.problems.map((p) => [p.rule, p.line]),
    [["map-empty", 1]],
  );
  assert.equal(check.ok, false);
});

test("Story 18: checkFeatureMap flags a feature file the index does not link", () => {
  const check = checkFeatureMap({
    index: "- [Greeting CLI](greeting-cli.md)\n",
    features: [
      { file: "greeting-cli.md", text: VALID_GREETING_CLI },
      { file: "farewell-cli.md", text: VALID_FAREWELL_CLI },
    ],
  });
  assert.equal(check.index.ok, false);
  assert.equal(check.index.problems.length, 1);
  assert.equal(check.index.problems[0]?.rule, "index-missing");
  assert.equal(check.index.problems[0]?.line, 1);
  assert.ok(check.index.problems[0]?.message.includes("farewell-cli.md"));
  assert.equal(check.features.every((feature) => feature.ok), true);
  assert.equal(check.ok, false);
});

test("Story 18: checkFeatureMap flags a dead .md link and ignores URLs, parent paths and non-markdown links", () => {
  const check = checkFeatureMap({
    index: `${VALID_README}- [Gone](gone.md)\n- [Site](https://example.com/x.md)\n- [Up](../other.md)\n- [Notes](notes.txt)\n`,
    features: [
      { file: "greeting-cli.md", text: VALID_GREETING_CLI },
      { file: "farewell-cli.md", text: VALID_FAREWELL_CLI },
    ],
  });
  assert.equal(check.index.problems.length, 1);
  assert.equal(check.index.problems[0]?.rule, "index-dead");
  assert.equal(check.index.problems[0]?.line, 5);
  assert.ok(check.index.problems[0]?.message.includes("gone.md"));
});

test("Story 18: checkFeatureMap flags a feature file linked twice as index-duplicate", () => {
  const index = `# Features

- [Greeting CLI](greeting-cli.md)
- [Greeting again](greeting-cli.md)
- [Farewell CLI](farewell-cli.md)
`;
  const check = checkFeatureMap({
    index,
    features: [
      { file: "greeting-cli.md", text: VALID_GREETING_CLI },
      { file: "farewell-cli.md", text: VALID_FAREWELL_CLI },
    ],
  });
  assert.equal(check.index.problems.length, 1);
  assert.equal(check.index.problems[0]?.rule, "index-duplicate");
  assert.equal(check.index.problems[0]?.line, 4);
  assert.ok(check.index.problems[0]?.message.includes("greeting-cli.md"));
  assert.equal(check.ok, false);
});

test("Story 18: checkFeatureMap reports ok false when one feature fails even if the index is ok", () => {
  const check = checkFeatureMap({
    index: VALID_README,
    features: [
      { file: "greeting-cli.md", text: VALID_GREETING_CLI },
      { file: "farewell-cli.md", text: "no heading\n" },
    ],
  });
  assert.equal(check.index.ok, true);
  assert.equal(check.ok, false);
  const farewell = check.features.find((feature) => feature.file === "farewell-cli.md");
  assert.equal(farewell?.ok, false);
  assert.ok((farewell?.problems.length ?? 0) > 0);
});

test("Story 18: checkFeatureMap includes file-name problems in the feature entry", () => {
  const check = checkFeatureMap({
    index: "- [Bad](Bad_Name.md)\n",
    features: [{ file: "Bad_Name.md", text: VALID_GREETING_CLI }],
  });
  assert.equal(check.index.ok, true);
  assert.equal(check.features[0]?.id, "Bad_Name");
  assert.equal(check.features[0]?.ok, false);
  assert.ok(check.features[0]?.problems.some((p) => p.rule === "file-name"));
});
