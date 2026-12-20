import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { detectRepo, featureId, type RepoFiles } from "../../src/core/detect.ts";

let previousHome: string | undefined;
let previousProfiles: string | undefined;

before(() => {
  previousHome = process.env.OMP_VERIFY_HOME;
  previousProfiles = process.env.OMP_VERIFY_PROFILES_DIR;
  process.env.OMP_VERIFY_HOME = mkdtempSync(join(tmpdir(), "omp-verify-detect-home-"));
  process.env.OMP_VERIFY_PROFILES_DIR = mkdtempSync(
    join(tmpdir(), "omp-verify-detect-profiles-"),
  );
});

after(() => {
  if (previousHome === undefined) {
    delete process.env.OMP_VERIFY_HOME;
  } else {
    process.env.OMP_VERIFY_HOME = previousHome;
  }
  if (previousProfiles === undefined) {
    delete process.env.OMP_VERIFY_PROFILES_DIR;
  } else {
    process.env.OMP_VERIFY_PROFILES_DIR = previousProfiles;
  }
});

function memoryFiles(
  entries: Record<string, string>,
  dirs: string[] = [],
): RepoFiles {
  const skipped: Record<string, true> = {
    ".git": true,
    node_modules: true,
    dist: true,
  };
  const list = (relDir: string): string[] => {
    let prefix = relDir.replaceAll("\\", "/");
    if (prefix === ".") {
      prefix = "";
    }
    while (prefix.startsWith("./")) {
      prefix = prefix.slice(2);
    }
    prefix = prefix.replace(/\/+$/, "");
    if (prefix.length > 0) {
      prefix += "/";
    }
    return Object.keys(entries)
      .filter((rel) => rel.startsWith(prefix))
      .filter(
        (rel) => !rel.split("/").some((segment) => skipped[segment] === true),
      )
      .sort();
  };
  return {
    read(rel) {
      return Object.hasOwn(entries, rel) ? (entries[rel] ?? null) : null;
    },
    exists(rel) {
      return Object.hasOwn(entries, rel) || dirs.includes(rel);
    },
    list,
  };
}

test("Rule: featureId lower-cases names and replaces non-alphanumeric runs with hyphens", () => {
  assert.equal(featureId("subagent_handover"), "subagent-handover");
  assert.equal(featureId("  My Tool!! "), "my-tool");
  assert.equal(featureId("a--B__c"), "a-b-c");
});

test("Rule: surface precedence orders primary and others", () => {
  const all = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({
        name: "all",
        omp: { extensions: ["./ext.ts"], skills: ["skills/a"] },
        bin: { x: "bin/x.js" },
      }),
      "ext.ts": 'registerTool("ext");\n',
      "skills/a/SKILL.md": "---\nname: skill-a\n---\n",
      "pyproject.toml": '[project.scripts]\npy = "pkg:main"\n',
    }),
  );
  assert.equal(all.surface?.kind, "omp-extension");
  assert.deepEqual(
    all.others.map((match) => match.kind),
    ["omp-skill", "node-cli", "python-cli"],
  );

  const withSkill = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({
        name: "skill-and-node",
        omp: { skills: ["skills/a"] },
        bin: { x: "bin/x.js" },
      }),
      "skills/a/SKILL.md": "---\nname: skill-a\n---\n",
      "pyproject.toml": '[project.scripts]\npy = "pkg:main"\n',
    }),
  );
  assert.equal(withSkill.surface?.kind, "omp-skill");
  assert.deepEqual(
    withSkill.others.map((match) => match.kind),
    ["node-cli", "python-cli"],
  );

  const withNode = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({ name: "node", bin: { x: "bin/x.js" } }),
      "pyproject.toml": '[project.scripts]\npy = "pkg:main"\n',
    }),
  );
  assert.equal(withNode.surface?.kind, "node-cli");
  assert.deepEqual(
    withNode.others.map((match) => match.kind),
    ["python-cli"],
  );
});

test("Rule: feature candidates dedupe ids and cap at five", () => {
  const source = [
    'registerTool("Foo Bar");',
    'registerTool("foo-bar");',
    'registerTool("beta");',
    'registerTool("gamma");',
    'registerTool("delta");',
    'registerTool("epsilon");',
    'registerTool("zeta");',
  ].join("\n");
  const detection = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({
        name: "many",
        omp: { extensions: ["./src/ext.ts"] },
      }),
      "src/ext.ts": source,
    }),
  );
  assert.equal(detection.featureCandidates.length, 5);
  assert.deepEqual(
    detection.featureCandidates.map((candidate) => candidate.id),
    ["foo-bar", "beta", "gamma", "delta", "epsilon"],
  );
  assert.equal(detection.featureCandidates[0]?.title, "Foo Bar");
  assert.equal(detection.featureCandidates[0]?.source.line, 1);
});

test("Rule: extension scan accepts string and multiline object literals and skips tests", () => {
  const extSource = [
    'pi.registerTool("shout");',
    'registerCommand({ name: "multi", description: "x" });',
    "registerTool({",
    "  name:",
    '    "wrapped"',
    "});",
    'registerTool({ description: "no", name: "late" });',
    "registerTool(name);",
    "other.registerCommand('single');",
  ].join("\n");
  const detection = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({
        name: "scan",
        omp: { extensions: ["./src/ext.ts"] },
      }),
      "src/ext.ts": extSource,
      "src/more.js": 'registerTool("js-tool");\n',
      "src/tests/helper.ts": 'registerTool("ignored-in-tests");\n',
    }),
  );
  assert.deepEqual(
    detection.featureCandidates.map(({ id, kind, source }) => ({
      id,
      kind,
      path: source.path,
      line: source.line,
    })),
    [
      { id: "shout", kind: "tool", path: "src/ext.ts", line: 1 },
      { id: "multi", kind: "command", path: "src/ext.ts", line: 2 },
      { id: "wrapped", kind: "tool", path: "src/ext.ts", line: 3 },
      { id: "single", kind: "command", path: "src/ext.ts", line: 9 },
      { id: "js-tool", kind: "tool", path: "src/more.js", line: 1 },
    ],
  );

  const whitespace = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({
        name: "whitespace",
        omp: { extensions: ["./src/ext.ts"] },
      }),
      "src/ext.ts": [
        'registerTool( "spaced");',
        "registerTool(",
        '"newline-string");',
        "registerTool(",
        '  { name: "newline-object" });',
      ].join("\n"),
    }),
  );
  assert.deepEqual(
    whitespace.featureCandidates.map(({ id, kind, source }) => ({
      id,
      kind,
      path: source.path,
      line: source.line,
    })),
    [
      { id: "spaced", kind: "tool", path: "src/ext.ts", line: 1 },
      { id: "newline-string", kind: "tool", path: "src/ext.ts", line: 2 },
      { id: "newline-object", kind: "tool", path: "src/ext.ts", line: 4 },
    ],
  );
});

test("Rule: node run command uses node for js extensions and first bin key order", () => {
  const cases: Array<{ bin: Record<string, string>; expected: string[] }> = [
    { bin: { a: "bin/a.js" }, expected: ["node", "bin/a.js"] },
    { bin: { a: "bin/a.mjs" }, expected: ["node", "bin/a.mjs"] },
    { bin: { a: "bin/a.cjs" }, expected: ["node", "bin/a.cjs"] },
    { bin: { a: "bin/a" }, expected: ["bin/a"] },
    { bin: { b: "bin/b", a: "bin/a.js" }, expected: ["bin/b"] },
  ];
  for (const { bin, expected } of cases) {
    const detection = detectRepo(
      memoryFiles({
        "package.json": JSON.stringify({ name: "node", bin }),
      }),
    );
    assert.deepEqual(detection.run?.command, expected);
    const firstKey = Object.keys(bin)[0] ?? "";
    assert.equal(detection.run?.source, `package.json#bin.${firstKey}`);
  }

  const stringBin = detectRepo(
    memoryFiles({
      "package.json": JSON.stringify({ name: "str-bin", bin: "./cli.mjs" }),
    }),
  );
  assert.equal(stringBin.surface?.kind, "node-cli");
  assert.deepEqual(stringBin.run?.command, ["node", "./cli.mjs"]);
  assert.equal(stringBin.run?.source, "package.json#bin.str-bin");
});

test("Rule: python run command uses uv only with uv.lock and python -m module otherwise", () => {
  const files = {
    "pyproject.toml": '[project.scripts]\nfoo = "pkg.mod:main"\n',
  };
  const noLock = detectRepo(memoryFiles(files));
  assert.deepEqual(noLock.run, {
    command: ["python", "-m", "pkg.mod"],
    source: "pyproject.toml#project.scripts.foo",
  });

  const withLock = detectRepo(memoryFiles({ ...files, "uv.lock": "version = 1\n" }));
  assert.deepEqual(withLock.run, {
    command: ["uv", "run", "foo"],
    source: "pyproject.toml#project.scripts.foo",
  });
});

test("Rule: pyproject scripts parses single-line project.scripts entries", () => {
  const detection = detectRepo(
    memoryFiles({
      "pyproject.toml": [
        "[project.scripts]",
        'foo = "pkg.mod:main"',
        'bar = "pkg.other:run"',
        "# comment = \"pkg.x:y\"",
        "",
        "[tool.other]",
        'baz = "nope:main"',
      ].join("\n"),
    }),
  );
  assert.equal(detection.surface?.kind, "python-cli");
  assert.deepEqual(
    detection.featureCandidates.map(({ id, kind, source }) => ({
      id,
      kind,
      line: source.line,
    })),
    [
      { id: "foo", kind: "script", line: 2 },
      { id: "bar", kind: "script", line: 3 },
    ],
  );
  assert.deepEqual(detection.run, {
    command: ["python", "-m", "pkg.mod"],
    source: "pyproject.toml#project.scripts.foo",
  });
});

test("Rule: pytest harness comes from a pytest dependency or conftest.py", () => {
  const dependency = detectRepo(
    memoryFiles({
      "pyproject.toml": [
        "[project]",
        "dependencies = [",
        '  "pytest>=8",',
        "]",
        "",
        "[project.scripts]",
        'app = "app:main"',
      ].join("\n"),
    }),
  );
  assert.deepEqual(dependency.harnesses, [
    { kind: "pytest", path: "pyproject.toml", command: null },
  ]);

  const nameOnly = detectRepo(
    memoryFiles({
      "pyproject.toml": [
        "[project]",
        'name = "pytest-app"',
        "",
        "[project.scripts]",
        'app = "app:main"',
      ].join("\n"),
    }),
  );
  assert.deepEqual(nameOnly.harnesses, []);

  const covOnly = detectRepo(
    memoryFiles({
      "pyproject.toml": [
        "[project]",
        "dependencies = [",
        '  "pytest-cov>=5",',
        "]",
        "",
        "[project.scripts]",
        'app = "app:main"',
      ].join("\n"),
    }),
  );
  assert.deepEqual(covOnly.harnesses, []);

  const conftest = detectRepo(
    memoryFiles({
      "pyproject.toml": '[project.scripts]\napp = "app:main"\n',
      "tests/conftest.py": "import pytest\n",
    }),
  );
  assert.deepEqual(conftest.harnesses, [
    { kind: "pytest", path: "tests/conftest.py", command: null },
  ]);
});
