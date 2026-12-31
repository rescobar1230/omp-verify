import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SurfaceKind } from "./detect.ts";
import { VerifyError } from "./errors.ts";

const CONFIG_RELATIVE_PATH = join(".omp", "skills", "verify", "config.json");

export interface Proven {
  runId: string;
  runIds: string[];
  feature: string;
  at: string;
  driverVersion: string;
}

export interface RepoConfig {
  driver: { name: "omp-verify"; version: string };
  surface?: SurfaceKind;
  launch?: {
    extensions?: string[];
    skills?: string[];
    model?: string;
    thinking?: string;
    maxCostUsd?: number;
    maxTimeSec?: number;
    maxLogBytes?: number;
  };
  run?: { command: string[] };
  proven?: Proven | null;
}

export function gitRootFor(start: string): string | null {
  let current = start;
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function findConfig(cwd: string, explicit?: string): string | null {
  if (explicit !== undefined) {
    return resolve(cwd, explicit);
  }
  const start = resolve(cwd);
  const gitRoot = gitRootFor(start);
  let current = start;
  while (true) {
    const candidate = join(current, CONFIG_RELATIVE_PATH);
    if (existsSync(candidate)) {
      return candidate;
    }
    if (gitRoot !== null && current === gitRoot) {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function loadConfig(path: string): RepoConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Config ${path} cannot be read to obtain driver.version: ${reason}`,
      `Fix the path to ${path} (driver.version), then run omp-verify --help`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Config ${path} is not valid JSON and cannot provide driver.version: ${reason}`,
      `Fix JSON in ${path} (driver.version), then run omp-verify --help`,
    );
  }
  let driver: unknown;
  if (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    "driver" in raw
  ) {
    driver = raw.driver;
  }
  let version: unknown;
  if (
    typeof driver === "object" &&
    driver !== null &&
    !Array.isArray(driver) &&
    "version" in driver
  ) {
    version = driver.version;
  }
  if (typeof version !== "string" || version.length === 0) {
    throw new VerifyError(
      "precondition",
      `Config ${path} is missing driver.version`,
      `Set driver.version in ${path}, then run omp-verify --help`,
    );
  }
  // The required driver.version is validated above; optional RepoConfig fields pass through.
  const config = raw as RepoConfig;
  return config;
}

export function checkPin(
  config: RepoConfig,
  driverVersion: string,
  configPath: string,
): void {
  const pinned = config.driver.version;
  if (pinned === driverVersion) {
    return;
  }
  throw new VerifyError(
    "precondition",
    `config pins ${pinned}, driver is ${driverVersion}`,
    `npm install -g omp-verify@${pinned} or edit driver.version in ${configPath}`,
  );
}
