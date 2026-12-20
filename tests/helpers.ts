import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const BIN_PATH = fileURLToPath(new URL("../bin/omp-verify", import.meta.url));

export interface CliResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "omp-verify-test-"));
  process.env.OMP_VERIFY_HOME = join(dir, "omp-verify-home");
  return fn(dir);
}

export function makeTempGitRepo(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

export function writeConfig(repoRoot: string, config: unknown): string {
  const dir = join(repoRoot, ".omp", "skills", "verify");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config, null, 2));
  return path;
}

export function baseEnv(homeDir: string): NodeJS.ProcessEnv {
  return { OMP_VERIFY_HOME: homeDir };
}

export async function spawnCli(
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; binPath?: string },
): Promise<CliResult> {
  const bin = opts.binPath ?? BIN_PATH;
  const { promise, resolve, reject } = Promise.withResolvers<CliResult>();
  const child = spawn(bin, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => resolve({ stdout, stderr, code }));
  return await promise;
}

export function parseJsonObject(stdout: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stdout);
  assert.ok(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    `stdout must be one JSON object, got: ${stdout}`,
  );
  return parsed as Record<string, unknown>;
}
