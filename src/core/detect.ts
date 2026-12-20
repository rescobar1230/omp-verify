export type SurfaceKind = "omp-extension" | "omp-skill" | "node-cli" | "python-cli";

export interface RepoFiles {
  read(rel: string): string | null;
  exists(rel: string): boolean;
  list(relDir: string): string[];
}

export interface SurfaceMatch {
  kind: SurfaceKind;
  markers: string[];
}

export interface RunCommand {
  command: string[];
  source: string;
}

export interface Harness {
  kind: "npm-script" | "node-test" | "vitest" | "jest" | "pytest" | "manual-verification";
  path: string;
  command: string[] | null;
}

export interface FeatureCandidate {
  id: string;
  title: string;
  kind: "tool" | "command" | "skill" | "bin" | "script";
  source: { path: string; line: number };
}

export interface Detection {
  surface: SurfaceMatch | null;
  others: SurfaceMatch[];
  run: RunCommand | null;
  extensions: string[];
  skills: string[];
  harnesses: Harness[];
  featureCandidates: FeatureCandidate[];
  existingSkill: string | null;
}

interface ExtensionEntry {
  name: string;
  kind: "tool" | "command";
  path: string;
  line: number;
}

interface BinEntry {
  name: string;
  path: string;
}

interface ScriptEntry {
  name: string;
  module: string;
  line: number;
}

const SKIPPED_SEGMENTS = new Set(["node_modules", "dist", "tests"]);

function readPackageJson(files: RepoFiles): { text: string; data: Record<string, unknown> } | null {
  const text = files.read("package.json");
  if (text === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return { text, data: parsed as Record<string, unknown> };
  } catch {
    return null;
  }
}

function isPytestRequirement(value: string): boolean {
  return /^pytest(?=$|[\s\[<>=!~;,])/.test(value.trim());
}

function scanDependencyArrayLine(
  text: string,
  startDepth: number,
): { found: boolean; depth: number } {
  let depth = startDepth;
  let quote: string | null = null;
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (quote !== null) {
      if (char === "\\" && quote === '"') {
        index += 1;
        current += text[index] ?? "";
      } else if (char === quote) {
        if (isPytestRequirement(current)) {
          return { found: true, depth };
        }
        quote = null;
        current = "";
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current = "";
    } else if (char === "#") {
      break;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
    }
  }
  return { found: false, depth };
}

function pyprojectHasPytestDependency(text: string): boolean {
  let section = "";
  let arrayDepth = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (arrayDepth > 0) {
      const scanned = scanDependencyArrayLine(rawLine, arrayDepth);
      if (scanned.found) {
        return true;
      }
      arrayDepth = scanned.depth;
      continue;
    }
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    if (
      section === "tool.poetry.dependencies" ||
      section === "tool.poetry.dev-dependencies" ||
      /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)
    ) {
      if (/^(?:"pytest"|'pytest'|pytest)\s*=/.test(line)) {
        return true;
      }
      continue;
    }
    let remainder: string | null = null;
    if (section === "project") {
      const match =
        /^(?:dependencies|optional-dependencies\.[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
      if (match) {
        remainder = match[1] ?? "";
      }
    } else if (
      section === "project.optional-dependencies" ||
      section === "dependency-groups"
    ) {
      const match = /^[A-Za-z0-9_.-]+\s*=\s*(.*)$/.exec(line);
      if (match) {
        remainder = match[1] ?? "";
      }
    }
    if (remainder !== null) {
      const scanned = scanDependencyArrayLine(remainder, 0);
      if (scanned.found) {
        return true;
      }
      arrayDepth = scanned.depth;
    }
  }
  return false;
}

function collectHarnesses(
  files: RepoFiles,
  pkg: { text: string; data: Record<string, unknown> } | null,
): Harness[] {
  const harnesses: Harness[] = [];

  if (pkg !== null) {
    const scriptsValue = pkg.data["scripts"];
    const scripts: Record<string, unknown> =
      typeof scriptsValue === "object" &&
      scriptsValue !== null &&
      !Array.isArray(scriptsValue)
        ? (scriptsValue as Record<string, unknown>)
        : {};
    for (const name of ["test", "check"]) {
      if (typeof scripts[name] === "string") {
        harnesses.push({
          kind: "npm-script",
          path: "package.json",
          command: ["npm", "run", name],
        });
      }
    }
    const scriptsText = Object.values(scripts)
      .filter((value): value is string => typeof value === "string")
      .join("\n");
    if (/\bnode\b[^\n]*--test\b/.test(scriptsText)) {
      harnesses.push({ kind: "node-test", path: "package.json", command: null });
    }
    const devDependenciesValue = pkg.data["devDependencies"];
    const devDependencies =
      typeof devDependenciesValue === "object" &&
      devDependenciesValue !== null &&
      !Array.isArray(devDependenciesValue)
        ? (devDependenciesValue as Record<string, unknown>)
        : {};
    if (/\bvitest\b/.test(scriptsText) || Object.hasOwn(devDependencies, "vitest")) {
      harnesses.push({ kind: "vitest", path: "package.json", command: null });
    }
    if (/\bjest\b/.test(scriptsText) || Object.hasOwn(devDependencies, "jest")) {
      harnesses.push({ kind: "jest", path: "package.json", command: null });
    }
  }

  const pyproject = files.read("pyproject.toml");
  let pytestInPyproject = false;
  if (pyproject !== null) {
    if (
      pyprojectHasPytestDependency(pyproject) ||
      pyproject
        .split("\n")
        .some((rawLine) => rawLine.trim() === "[tool.pytest.ini_options]")
    ) {
      pytestInPyproject = true;
    }
  }
  const allFiles = files.list("");
  const conftestFiles = allFiles
    .filter((rel) => rel.split("/").pop() === "conftest.py")
    .sort();
  if (pytestInPyproject) {
    harnesses.push({ kind: "pytest", path: "pyproject.toml", command: null });
  } else if (conftestFiles[0] !== undefined) {
    harnesses.push({ kind: "pytest", path: conftestFiles[0], command: null });
  }

  for (const rel of allFiles) {
    if (/^docs\/verification\/[^/]+\.md$/.test(rel)) {
      harnesses.push({ kind: "manual-verification", path: rel, command: null });
    }
  }

  return harnesses;
}

function manifestExtensions(pkg: Record<string, unknown>): string[] {
  const entries: string[] = [];
  for (const key of ["omp", "pi"]) {
    const section = pkg[key];
    if (typeof section !== "object" || section === null || Array.isArray(section)) {
      continue;
    }
    const extensions = (section as Record<string, unknown>)["extensions"];
    if (Array.isArray(extensions)) {
      for (const entry of extensions) {
        if (typeof entry === "string" && !entries.includes(entry)) {
          entries.push(entry);
        }
      }
    }
  }
  return entries;
}

function manifestBins(pkg: Record<string, unknown>): BinEntry[] {
  const bin = pkg["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    const name = typeof pkg["name"] === "string" && pkg["name"].length > 0 ? pkg["name"] : "bin";
    return [{ name, path: bin }];
  }
  if (typeof bin !== "object" || bin === null || Array.isArray(bin)) {
    return [];
  }
  const entries: BinEntry[] = [];
  for (const [name, path] of Object.entries(bin as Record<string, unknown>)) {
    if (typeof path === "string") {
      entries.push({ name, path });
    }
  }
  return entries;
}

function pyprojectScripts(files: RepoFiles): ScriptEntry[] {
  const text = files.read("pyproject.toml");
  if (text === null) {
    return [];
  }
  const scripts: ScriptEntry[] = [];
  let section = "";
  let lineNumber = 0;
  for (const rawLine of text.split("\n")) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    if (section !== "project.scripts") {
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*(["'])([^"']+)\2/.exec(line);
    if (!match) {
      continue;
    }
    const module = (match[3] ?? "").split(":")[0]?.trim() ?? "";
    if (match[1] !== undefined && module.length > 0) {
      scripts.push({ name: match[1], module, line: lineNumber });
    }
  }
  return scripts;
}

function manifestHasSkills(pkg: Record<string, unknown>): boolean {
  for (const key of ["omp", "pi"]) {
    const section = pkg[key];
    if (typeof section !== "object" || section === null || Array.isArray(section)) {
      continue;
    }
    const skills = (section as Record<string, unknown>)["skills"];
    if (Array.isArray(skills) && skills.length > 0) {
      return true;
    }
    if (typeof skills === "string" && skills.length > 0) {
      return true;
    }
    if (typeof skills === "object" && skills !== null && Object.keys(skills).length > 0) {
      return true;
    }
  }
  return false;
}

function skillFiles(files: RepoFiles): string[] {
  return files
    .list("")
    .filter((rel) => rel === "SKILL.md" || /^skills\/[^/]+\/SKILL\.md$/.test(rel))
    .sort();
}

function skillNameFromFrontmatter(content: string): { name: string; line: number } | null {
  const lines = content.split("\n");
  if ((lines[0] ?? "").trim() !== "---") {
    return null;
  }
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "---") {
      return null;
    }
    const match = /^\s*name\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    let name = match[1] ?? "";
    if (
      name.length >= 2 &&
      ((name.startsWith('"') && name.endsWith('"')) ||
        (name.startsWith("'") && name.endsWith("'")))
    ) {
      name = name.slice(1, -1);
    }
    if (name.length > 0) {
      return { name, line: index + 1 };
    }
  }
  return null;
}

function extensionDirectory(entry: string): string {
  let rel = entry.replaceAll("\\", "/");
  while (rel.startsWith("./")) {
    rel = rel.slice(2);
  }
  rel = rel.replace(/^\/+/, "").replace(/\/+$/, "");
  const last = rel.split("/").pop() ?? "";
  if (last.includes(".")) {
    const slash = rel.lastIndexOf("/");
    return slash === -1 ? "" : rel.slice(0, slash);
  }
  return rel;
}

function scanExtensionFile(rel: string, content: string): ExtensionEntry[] {
  const results: ExtensionEntry[] = [];
  const callPattern = /\bregister(Tool|Command)\s*\(\s*/g;
  let line = 1;
  let countedTo = 0;
  let match: RegExpExecArray | null;
  while ((match = callPattern.exec(content)) !== null) {
    for (let index = countedTo; index < match.index; index += 1) {
      if (content[index] === "\n") {
        line += 1;
      }
    }
    countedTo = match.index;
    const rest = content.slice(callPattern.lastIndex);
    const stringMatch = /^(["'])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest);
    const objectMatch =
      /^\{\s*(?:"name"|'name'|name)\s*:\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest);
    const name = stringMatch?.[2] ?? objectMatch?.[2];
    if (name === undefined) {
      continue;
    }
    results.push({
      name,
      kind: match[1] === "Tool" ? "tool" : "command",
      path: rel,
      line,
    });
  }
  return results;
}

function extensionCandidates(files: RepoFiles, entries: string[]): ExtensionEntry[] {
  const scanned = new Set<string>();
  for (const entry of entries) {
    const dir = extensionDirectory(entry);
    for (const rel of files.list(dir)) {
      const segments = rel.split("/");
      if (segments.some((segment) => SKIPPED_SEGMENTS.has(segment))) {
        continue;
      }
      if (!rel.endsWith(".ts") && !rel.endsWith(".js")) {
        continue;
      }
      scanned.add(rel);
    }
  }
  const found: ExtensionEntry[] = [];
  for (const rel of [...scanned].sort()) {
    const content = files.read(rel);
    if (content !== null) {
      found.push(...scanExtensionFile(rel, content));
    }
  }
  return found;
}

function findBinEntryLine(text: string, binName: string): number {
  const lines = text.split("\n");
  const binLineIndex = lines.findIndex((line) => /"bin"\s*:/.test(line));
  if (binLineIndex === -1) {
    return 1;
  }
  const escaped = binName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`"${escaped}"\\s*:`);
  for (let index = binLineIndex; index < lines.length; index += 1) {
    if (pattern.test(lines[index] ?? "")) {
      return index + 1;
    }
  }
  return binLineIndex + 1;
}

export function featureId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function runCommandFor(files: RepoFiles, kind: SurfaceKind): RunCommand | null {
  switch (kind) {
    case "omp-extension":
    case "omp-skill":
      return { command: ["omp-verify", "omp", "launch"], source: "driver" };
    case "node-cli": {
      const pkg = readPackageJson(files);
      const first = manifestBins(pkg?.data ?? {})[0];
      if (first === undefined) {
        return null;
      }
      const command = /\.(?:js|mjs|cjs)$/.test(first.path)
        ? ["node", first.path]
        : [first.path];
      return { command, source: `package.json#bin.${first.name}` };
    }
    case "python-cli": {
      const first = pyprojectScripts(files)[0];
      if (first === undefined) {
        return null;
      }
      const command = files.exists("uv.lock")
        ? ["uv", "run", first.name]
        : ["python", "-m", first.module];
      return { command, source: `pyproject.toml#project.scripts.${first.name}` };
    }
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
}

export function detectRepo(files: RepoFiles): Detection {
  const pkg = readPackageJson(files);
  const pkgData = pkg?.data ?? {};
  const extensions = manifestExtensions(pkgData);
  const skillPaths = skillFiles(files);
  const hasManifestSkills = manifestHasSkills(pkgData);
  const bins = manifestBins(pkgData);
  const scripts = pyprojectScripts(files);

  const matches: SurfaceMatch[] = [];
  if (extensions.length > 0) {
    matches.push({ kind: "omp-extension", markers: ["package.json"] });
  }
  if (skillPaths.length > 0 || hasManifestSkills) {
    const markers = [
      ...skillPaths,
      ...(hasManifestSkills ? ["package.json"] : []),
    ].sort();
    matches.push({ kind: "omp-skill", markers });
  }
  if (bins.length > 0) {
    matches.push({ kind: "node-cli", markers: ["package.json"] });
  }
  if (scripts.length > 0) {
    matches.push({ kind: "python-cli", markers: ["pyproject.toml"] });
  }

  const surface = matches[0] ?? null;
  const others = matches.slice(1);

  const run = surface !== null ? runCommandFor(files, surface.kind) : null;
  const candidates: FeatureCandidate[] = [];

  for (const match of matches) {
    switch (match.kind) {
      case "omp-extension":
        for (const entry of extensionCandidates(files, extensions)) {
          candidates.push({
            id: featureId(entry.name),
            title: entry.name,
            kind: entry.kind,
            source: { path: entry.path, line: entry.line },
          });
        }
        break;
      case "omp-skill":
        for (const rel of skillPaths) {
          const content = files.read(rel);
          if (content === null) {
            continue;
          }
          const parsed = skillNameFromFrontmatter(content);
          if (parsed === null) {
            continue;
          }
          candidates.push({
            id: featureId(parsed.name),
            title: parsed.name,
            kind: "skill",
            source: { path: rel, line: parsed.line },
          });
        }
        break;
      case "node-cli":
        for (const bin of bins) {
          candidates.push({
            id: featureId(bin.name),
            title: bin.name,
            kind: "bin",
            source: {
              path: "package.json",
              line: findBinEntryLine(pkg?.text ?? "", bin.name),
            },
          });
        }
        break;
      case "python-cli":
        for (const script of scripts) {
          candidates.push({
            id: featureId(script.name),
            title: script.name,
            kind: "script",
            source: { path: "pyproject.toml", line: script.line },
          });
        }
        break;
      default: {
        const exhaustive: never = match.kind;
        throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
      }
    }
  }

  const uniqueCandidates: FeatureCandidate[] = [];
  const seenIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenIds.has(candidate.id)) {
      continue;
    }
    seenIds.add(candidate.id);
    uniqueCandidates.push(candidate);
    if (uniqueCandidates.length === 5) {
      break;
    }
  }

  return {
    surface,
    others,
    run,
    extensions,
    skills: skillPaths.map((rel) =>
      rel === "SKILL.md" ? "." : rel.slice(0, -"/SKILL.md".length),
    ),
    harnesses: collectHarnesses(files, pkg),
    featureCandidates: uniqueCandidates,
    existingSkill: files.exists(".omp/skills/verify") ? ".omp/skills/verify" : null,
  };
}
