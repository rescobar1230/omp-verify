import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { VerifyError } from "../../core/errors.ts";

const COMMAND_FIX = "Check PATH or pass --pass-env PATH";

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutable(
  name: string,
  pathEnv: string | undefined,
  cwd: string,
): string | null {
  if (name.length === 0) {
    return null;
  }
  if (name.includes("/")) {
    const candidate = isAbsolute(name) ? name : resolve(cwd, name);
    return isExecutableFile(candidate) ? candidate : null;
  }
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    const entry = dir.length === 0 ? "." : dir;
    const candidate = isAbsolute(entry) ? join(entry, name) : resolve(cwd, entry, name);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function assertCommandFound(
  command: string[],
  pathEnv: string | undefined,
  cwd: string,
): string {
  const name = command[0] ?? "";
  const resolved = resolveExecutable(name, pathEnv, cwd);
  if (resolved === null) {
    throw new VerifyError("precondition", `Command not found: ${name}`, COMMAND_FIX);
  }
  return resolved;
}

export function findScript(pathEnv: string | undefined, cwd: string): string {
  const found = resolveExecutable("script", pathEnv, cwd);
  if (found === null) {
    throw new VerifyError(
      "precondition",
      "PTY mode requires util-linux 'script', which was not found on PATH",
      "Install util-linux (provides script) or run without --pty",
    );
  }
  return found;
}

export function buildPtyCommand(argv: string[]): string {
  return argv
    .map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`)
    .join(" ");
}
