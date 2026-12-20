import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJsonObject, spawnCli, withTempDir } from "../helpers.ts";

const SKILL_PATH = fileURLToPath(
  new URL("../../skills/create-verify/SKILL.md", import.meta.url),
);

interface SkillLine {
  line: number;
  path: string[];
  options: string[];
}

function fencedShOmpVerifyLines(text: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  let fence: { char: string; length: number; sh: boolean } | null = null;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (fence === null) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening !== null) {
        const marker = opening[1] ?? "";
        fence = {
          char: marker[0] ?? "",
          length: marker.length,
          sh: (opening[2] ?? "").trim() === "sh",
        };
      }
      continue;
    }
    const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (
      closing !== null &&
      (closing[1]?.[0] ?? "") === fence.char &&
      (closing[1]?.length ?? 0) >= fence.length
    ) {
      fence = null;
      continue;
    }
    const first = line.trimStart().split(/\s+/)[0] ?? "";
    if (fence.sh && first === "omp-verify") {
      found.push({ line: index + 1, text: line });
    }
  }
  return found;
}

function parseSkillLine(entry: { line: number; text: string }): SkillLine {
  const tokens = entry.text.trim().split(/\s+/);
  const args = tokens.slice(1);
  const path: string[] = [];
  for (const token of args) {
    if (token === "--" || token.startsWith("-") || token.startsWith("<")) {
      break;
    }
    if (!/^[a-z][a-z-]*$/.test(token)) {
      break;
    }
    path.push(token);
  }
  const options: string[] = [];
  for (const token of args) {
    if (token === "--") {
      break;
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      options.push(equals === -1 ? token : token.slice(0, equals));
    }
  }
  return { line: entry.line, path, options };
}

test("Story 16: every omp-verify command in the create-verify skill resolves through --help and names only options that help lists", async () => {
  const skillText = readFileSync(SKILL_PATH, "utf8");
  const parsed = fencedShOmpVerifyLines(skillText).map(parseSkillLine);

  await withTempDir(async (dir) => {
    const cwd = join(dir, "cwd");
    mkdirSync(cwd, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      OMP_VERIFY_HOME: join(dir, "home"),
      OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
    };

    const helpByPath = new Map<
      string,
      { code: number | null; stdout: string; stderr: string }
    >();
    for (const entry of parsed) {
      const command = entry.path.join(" ");
      if (helpByPath.has(command)) {
        continue;
      }
      const result = await spawnCli([...entry.path, "--help"], { cwd, env });
      helpByPath.set(command, result);
    }

    for (const entry of parsed) {
      const command = entry.path.join(" ");
      const label = `skills/create-verify/SKILL.md:${entry.line}`;
      const result = helpByPath.get(command);
      assert.ok(result !== undefined);
      assert.equal(
        result.code,
        0,
        `${label}: omp-verify ${command} --help exited ${String(result.code)} (expected 0): ${result.stdout}${result.stderr}`,
      );
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, true, `${label}: omp-verify ${command} --help was not ok`);
      assert.equal(
        body.command,
        "help",
        `${label}: omp-verify ${command} --help did not report command "help"`,
      );
      const data = body.data as { options?: Array<{ name?: unknown }> } | undefined;
      const names = new Set(
        (data?.options ?? [])
          .map((option) => option.name)
          .filter((name): name is string => typeof name === "string"),
      );
      for (const option of entry.options) {
        assert.ok(
          names.has(option),
          `${label}: option ${option} is missing from omp-verify ${command} --help options [${[...names].join(", ")}]`,
        );
      }
    }

    const resolved = new Set(parsed.map((entry) => entry.path.join(" ")));
    const required = ["doctor", "detect", "init", "map check", "proof run", "evidence"];
    for (const command of required) {
      assert.ok(
        resolved.has(command),
        `skills/create-verify/SKILL.md: no sh line resolves to omp-verify ${command}; the skill must cover every CLI step`,
      );
    }
  });
});
