import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { canonicalPath } from "../../core/cleanup-plan.ts";
import { VerifyError } from "../../core/errors.ts";

export interface ExtensionSpec {
  path: string;
  source: "config" | "option";
}

export interface ExtensionStatus extends ExtensionSpec {
  loaded: boolean;
  error?: string;
}

const DEFAULT_CONFIG_PATH = ".omp/skills/verify/config.json";

export function resolveExtensions(input: {
  options: string[];
  cwd: string;
  config: { paths: string[]; repoRoot: string; configPath: string } | null;
}): ExtensionSpec[] {
  const configPath = input.config?.configPath ?? DEFAULT_CONFIG_PATH;
  const fix = `pass an existing extension directory or file to --extension, or edit launch.extensions in ${configPath}`;
  const specs: ExtensionSpec[] = [];
  const seen = new Set<string>();
  const add = (
    given: string,
    base: string,
    source: ExtensionSpec["source"],
    origin: string,
  ): void => {
    const resolved = resolve(base, given);
    if (!existsSync(resolved)) {
      const resolvedNote = resolved === given ? "" : ` (resolved to ${resolved})`;
      throw new VerifyError(
        "precondition",
        `Extension path ${given} does not exist${resolvedNote} (from ${origin})`,
        fix,
      );
    }
    const real = realpathSync(resolved);
    if (seen.has(real)) {
      return;
    }
    seen.add(real);
    specs.push({ path: real, source });
  };
  if (input.config !== null) {
    for (const path of input.config.paths) {
      add(path, input.config.repoRoot, "config", input.config.configPath);
    }
  }
  for (const path of input.options) {
    add(path, input.cwd, "option", "--extension");
  }
  return specs;
}

function isUnder(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function extensionStatus(
  specs: ExtensionSpec[],
  startupErrors: { extensionPath: string; error: string }[],
): { extensions: ExtensionStatus[]; unexpected: { extensionPath: string; error: string }[] } {
  const extensions: ExtensionStatus[] = specs.map((spec) => ({ ...spec, loaded: true }));
  const specPaths = specs.map((spec) => canonicalPath(spec.path));
  const specDirs = specPaths.map(isDirectory);
  const unexpected: { extensionPath: string; error: string }[] = [];
  for (const { extensionPath, error } of startupErrors) {
    const canonical = canonicalPath(extensionPath);
    const index = specPaths.findIndex(
      (specPath, i) =>
        canonical === specPath || ((specDirs[i] ?? false) && isUnder(specPath, canonical)),
    );
    if (index === -1) {
      unexpected.push({ extensionPath, error });
      continue;
    }
    const status = extensions[index];
    if (status !== undefined && status.loaded) {
      status.loaded = false;
      status.error = error;
    }
  }
  return { extensions, unexpected };
}
