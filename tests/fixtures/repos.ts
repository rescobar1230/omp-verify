import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FixtureKind =
  | "omp-extension"
  | "node-cli"
  | "python-cli-uv"
  | "python-cli"
  | "python-pytest"
  | "omp-skill"
  | "mixed"
  | "no-marker"
  | "node-harnesses"
  | "existing-skill";

function write(dir: string, rel: string, content: string): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

const EXTENSION_SOURCE = [
  'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
  "",
  "export default function (pi: ExtensionAPI) {",
  '  pi.registerTool({ name: "shout", description: "Shout" });',
  "}",
  "",
].join("\n");

const OMP_EXTENSION_PACKAGE = [
  "{",
  '  "name": "shout-ext",',
  '  "omp": {',
  '    "extensions": ["./src/extension.ts"]',
  "  }",
  "}",
  "",
].join("\n");

const NODE_CLI_PACKAGE = [
  "{",
  '  "name": "x-cli",',
  '  "bin": {',
  '    "x": "bin/x.js"',
  "  }",
  "}",
  "",
].join("\n");

const PYPROJECT_SCRIPTS = [
  "[project]",
  'name = "app"',
  'version = "0.1.0"',
  "",
  "[project.scripts]",
  'foo = "pkg.mod:main"',
  "",
].join("\n");

const PYPROJECT_PYTEST = [
  "[project]",
  'name = "app"',
  'version = "0.1.0"',
  "",
  "[project.scripts]",
  'app = "app.cli:main"',
  "",
  "[tool.pytest.ini_options]",
  'addopts = "-q"',
  "",
].join("\n");

const SKILL_ROOT = [
  "---",
  "name: hello-skill",
  "description: Greet",
  "---",
  "",
].join("\n");

const MIXED_PACKAGE = [
  "{",
  '  "name": "mixed",',
  '  "pi": {',
  '    "extensions": ["./ext/main.ts"],',
  '    "skills": ["skills/help"]',
  "  },",
  '  "bin": {',
  '    "mixed": "bin/cli.mjs"',
  "  }",
  "}",
  "",
].join("\n");

const MIXED_EXTENSION = [
  'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
  "",
  "export default function (pi: ExtensionAPI) {",
  '  pi.registerCommand("ping");',
  "}",
  "",
].join("\n");

const MIXED_SKILL = [
  "---",
  "name: help",
  "description: Help",
  "---",
  "",
].join("\n");

const NO_MARKER_PACKAGE = [
  "{",
  '  "name": "markerless",',
  '  "scripts": {',
  '    "test": "node --test"',
  "  }",
  "}",
  "",
].join("\n");

const NODE_HARNESS_PACKAGE = [
  "{",
  '  "name": "h",',
  '  "bin": {',
  '    "h": "bin/h.mjs"',
  "  },",
  '  "scripts": {',
  '    "test": "node --test",',
  '    "check": "tsc --noEmit && vitest run"',
  "  },",
  '  "devDependencies": {',
  '    "jest": "^30.0.0"',
  "  }",
  "}",
  "",
].join("\n");

function writeFixtureFiles(kind: FixtureKind, dir: string): void {
  switch (kind) {
    case "omp-extension":
      write(dir, "package.json", OMP_EXTENSION_PACKAGE);
      write(dir, "src/extension.ts", EXTENSION_SOURCE);
      break;
    case "node-cli":
      write(dir, "package.json", NODE_CLI_PACKAGE);
      write(dir, "bin/x.js", 'console.log("x");\n');
      break;
    case "python-cli-uv":
      write(dir, "pyproject.toml", PYPROJECT_SCRIPTS);
      write(dir, "uv.lock", "version = 1\n");
      break;
    case "python-cli":
      write(dir, "pyproject.toml", PYPROJECT_SCRIPTS);
      break;
    case "python-pytest":
      write(dir, "pyproject.toml", PYPROJECT_PYTEST);
      break;
    case "omp-skill":
      write(dir, "SKILL.md", SKILL_ROOT);
      break;
    case "mixed":
      write(dir, "package.json", MIXED_PACKAGE);
      write(dir, "ext/main.ts", MIXED_EXTENSION);
      write(dir, "skills/help/SKILL.md", MIXED_SKILL);
      write(dir, "bin/cli.mjs", 'console.log("mixed");\n');
      break;
    case "no-marker":
      write(dir, "package.json", NO_MARKER_PACKAGE);
      write(dir, "docs/verification/manual.md", "# Manual\n");
      break;
    case "node-harnesses":
      write(dir, "package.json", NODE_HARNESS_PACKAGE);
      write(dir, "bin/h.mjs", 'console.log("h");\n');
      write(dir, "docs/verification/manual.md", "# Manual\n");
      break;
    case "existing-skill":
      write(dir, "package.json", OMP_EXTENSION_PACKAGE);
      write(dir, "src/extension.ts", EXTENSION_SOURCE);
      write(dir, ".omp/skills/verify/SKILL.md", "# Verify\n");
      break;
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unknown fixture kind: ${String(exhaustive)}`);
    }
  }
}

export function makeFixtureRepo(kind: FixtureKind, dir: string): string {
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFixtureFiles(kind, dir);
  return dir;
}

export function makeGitFixtureRepo(kind: FixtureKind, dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFixtureFiles(kind, dir);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (args: string[]): void => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=omp-verify-test",
        "-c",
        "user.email=omp-verify-test@example.invalid",
        ...args,
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
  };
  run(["-c", "init.defaultBranch=main", "init", "-q"]);
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "initial fixture"]);
  return dir;
}
