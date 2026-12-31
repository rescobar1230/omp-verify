import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BIN_PATH = fileURLToPath(new URL("../bin/omp-verify", import.meta.url));
export const FAKE_OMP_BIN = fileURLToPath(new URL("./fakes/fake-omp", import.meta.url));
export const BASIC_SCENARIO_PATH = fileURLToPath(
  new URL("./fakes/scenarios/basic.json", import.meta.url),
);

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

export interface OmpTestEnv {
  home: string;
  profilesDir: string;
  env: NodeJS.ProcessEnv;
}

export function ompEnv(extra?: NodeJS.ProcessEnv): OmpTestEnv {
  const base = process.env.XDG_RUNTIME_DIR ?? "/tmp";
  const dir = mkdtempSync(join(base, "ovt-"));
  const home = join(dir, "home");
  const profilesDir = join(dir, "profiles");
  return {
    home,
    profilesDir,
    env: {
      ...extra,
      OMP_VERIFY_HOME: home,
      OMP_VERIFY_PROFILES_DIR: profilesDir,
    },
  };
}

export interface FakeOmpRecord {
  event?: string;
  argv?: string[];
  env?: Record<string, string>;
  envKeys?: string[];
  line?: string;
  [key: string]: unknown;
}

export interface FakeLaunchOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  scenario?: string | Record<string, unknown>;
  recordPath?: string;
  args?: string[];
}

export interface FakeLaunchResult {
  result: CliResult;
  body: Record<string, unknown>;
  recordPath: string;
  records: FakeOmpRecord[];
}

function readFakeRecords(path: string): FakeOmpRecord[] {
  if (!existsSync(path)) {
    return [];
  }
  const records: FakeOmpRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed as FakeOmpRecord);
      }
    } catch {
      // Ignore a partial line written by a killed fake process.
    }
  }
  return records;
}

export async function launchFake(opts: FakeLaunchOptions): Promise<FakeLaunchResult> {
  const home = opts.env.OMP_VERIFY_HOME;
  const dir = home === undefined ? opts.cwd : dirname(home);
  mkdirSync(dir, { recursive: true });
  const unique = `${process.hrtime.bigint()}-${Math.random().toString(16).slice(2, 8)}`;
  let scenarioPath: string;
  if (typeof opts.scenario === "string") {
    scenarioPath = opts.scenario;
  } else if (opts.scenario !== undefined) {
    scenarioPath = join(dir, `scenario-${unique}.json`);
    writeFileSync(scenarioPath, JSON.stringify(opts.scenario, null, 2));
  } else {
    scenarioPath = BASIC_SCENARIO_PATH;
  }
  const recordPath = opts.recordPath ?? join(dir, `fake-omp-record-${unique}.jsonl`);
  const result = await spawnCli(
    ["omp", "launch", "--omp-bin", FAKE_OMP_BIN, ...(opts.args ?? [])],
    {
      cwd: opts.cwd,
      env: {
        ...opts.env,
        FAKE_OMP_SCENARIO: scenarioPath,
        FAKE_OMP_RECORD: recordPath,
      },
    },
  );
  const body = parseJsonObject(result.stdout);
  return { result, body, recordPath, records: readFakeRecords(recordPath) };
}

export function killRecorded(root: string, runId?: string): void {
  const runsDir = join(root, "runs");
  if (!existsSync(runsDir)) {
    return;
  }
  const runIds =
    runId === undefined
      ? readdirSync(runsDir)
      : existsSync(join(runsDir, runId))
        ? [runId]
        : [];
  for (const id of runIds) {
    const statePath = join(runsDir, id, "state.json");
    if (!existsSync(statePath)) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) {
      continue;
    }
    const pids = "pids" in parsed ? parsed.pids : undefined;
    if (!Array.isArray(pids)) {
      continue;
    }
    for (const entry of pids) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const pid = "pid" in entry ? entry.pid : undefined;
      const pgid = "pgid" in entry ? entry.pgid : undefined;
      if (typeof pgid === "number") {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      if (typeof pid === "number") {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }
}

export async function waitUntil(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}
