import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";

export interface SkillSpec {
  path: string;
  source: "config" | "option";
  name: string;
}

export interface SkillCopy extends SkillSpec {
  copiedTo: string;
}

const DEFAULT_CONFIG_PATH = ".omp/skills/verify/config.json";
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function frontmatterName(skillMdPath: string): string | null {
  const lines = readFileSync(skillMdPath, "utf8").split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") {
    return null;
  }
  let found: string | null = null;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "---") {
      return found;
    }
    if (found !== null) {
      continue;
    }
    const match = /^\s*name\s*:\s*(.*)$/.exec(line);
    if (match !== null) {
      let value = (match[1] ?? "").trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      if (value.length > 0) {
        found = value;
      }
    }
  }
  return null;
}

function skillName(real: string, skillMdPath: string, fix: string): string {
  const name = frontmatterName(skillMdPath) ?? basename(real);
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new VerifyError(
      "precondition",
      `Skill name "${name}" in ${skillMdPath} does not match ^[a-z0-9][a-z0-9-]*$`,
      fix,
    );
  }
  return name;
}

export function resolveSkills(input: {
  options: string[];
  cwd: string;
  config: { paths: string[]; repoRoot: string; configPath: string } | null;
}): SkillSpec[] {
  const configPath = input.config?.configPath ?? DEFAULT_CONFIG_PATH;
  const fix = `pass a directory holding SKILL.md to --skill, or edit launch.skills in ${configPath}`;
  const specs: SkillSpec[] = [];
  const byReal = new Map<string, SkillSpec>();
  const add = (
    given: string,
    base: string,
    source: SkillSpec["source"],
    origin: string,
  ): void => {
    const resolved = resolve(base, given);
    if (!isDirectory(resolved) || !isFile(join(resolved, "SKILL.md"))) {
      throw new VerifyError(
        "precondition",
        `Skill path ${given} (resolved to ${resolved}) is not a directory holding SKILL.md (from ${origin})`,
        fix,
      );
    }
    const real = realpathSync(resolved);
    const existing = byReal.get(real);
    if (existing !== undefined) {
      if (source === "option") {
        existing.source = "option";
      }
      return;
    }
    const skillMdPath = join(real, "SKILL.md");
    const name = skillName(real, skillMdPath, fix);
    const spec: SkillSpec = { path: real, source, name };
    byReal.set(real, spec);
    specs.push(spec);
  };
  if (input.config !== null) {
    for (const path of input.config.paths) {
      add(path, input.config.repoRoot, "config", input.config.configPath);
    }
  }
  for (const path of input.options) {
    add(path, input.cwd, "option", "--skill");
  }
  const byName = new Map<string, SkillSpec>();
  for (const spec of specs) {
    const existing = byName.get(spec.name);
    if (existing !== undefined) {
      throw new VerifyError(
        "precondition",
        `Duplicate skill name "${spec.name}" from ${existing.path} and ${spec.path}`,
        fix,
      );
    }
    byName.set(spec.name, spec);
  }
  return specs;
}

const SKIP_ENTRIES: Record<string, true> = { ".git": true, node_modules: true };

function copyDir(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source)) {
    if (SKIP_ENTRIES[entry] === true) {
      continue;
    }
    const from = join(source, entry);
    const to = join(destination, entry);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to);
    } else if (stat.isDirectory()) {
      copyDir(from, to);
    } else if (stat.isFile()) {
      copyFileSync(from, to);
    }
  }
}

export function copySkills(specs: SkillSpec[], scratchDir: string): SkillCopy[] {
  return specs.map((spec) => {
    const copiedTo = join(scratchDir, ".omp", "skills", spec.name);
    try {
      copyDir(spec.path, copiedTo);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to copy skill ${spec.path} to ${copiedTo}: ${detail}`);
    }
    return { ...spec, copiedTo };
  });
}
