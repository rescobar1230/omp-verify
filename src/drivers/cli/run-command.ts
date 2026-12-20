import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CommandContext } from "../../cli/registry.ts";
import { SCRATCH_BOUND_ENV, scrubEnv } from "../../core/env-allowlist.ts";
import { VerifyError } from "../../core/errors.ts";
import { appendEvent, writeSummary, type Summary } from "../../core/evidence.ts";
import { diff, snapshot, type Manifest } from "../../core/file-manifest.ts";
import { newRunId } from "../../core/run-id.ts";
import { createRun, runRoot, updateRunState, type RunState } from "../../core/run-store.ts";
import { procIdentity } from "../process/proc-identity.ts";
import { assertCommandFound, buildPtyCommand, findScript } from "./pty.ts";

const COMMAND_FIX = "Check PATH or pass --pass-env PATH";

export interface CliRunInput {
  command: string[];
  pty: boolean;
  timeoutSec: number;
  env: string[];
  passEnv: string[];
  seed: string | null;
  expectExit: number | null;
}

interface ChildOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function parseEnvPairs(pairs: string[]): Record<string, string> {
  const set: Record<string, string> = {};
  for (const pair of pairs) {
    const equalsIndex = pair.indexOf("=");
    if (equalsIndex <= 0) {
      throw new VerifyError(
        "usage",
        `Option --env expects K=V, got: ${pair}`,
        "omp-verify cli run --help",
      );
    }
    const name = pair.slice(0, equalsIndex);
    if (SCRATCH_BOUND_ENV.includes(name)) {
      throw new VerifyError(
        "usage",
        `Option --env must not set ${name}: it always points into the run's scratch directory`,
        "omp-verify cli run --help",
      );
    }
    set[name] = pair.slice(equalsIndex + 1);
  }
  return set;
}

function validatePassEnv(passEnv: string[]): void {
  for (const name of passEnv) {
    if (SCRATCH_BOUND_ENV.includes(name)) {
      throw new VerifyError(
        "usage",
        `Option --pass-env must not pass ${name}: it always points into the run's scratch directory`,
        "omp-verify cli run --help",
      );
    }
  }
}

function validateInput(input: CliRunInput): void {
  if (input.command.length === 0) {
    throw new VerifyError(
      "usage",
      "Missing command after --",
      "omp-verify cli run --help",
    );
  }
  if (!Number.isFinite(input.timeoutSec) || input.timeoutSec <= 0) {
    throw new VerifyError(
      "usage",
      `Option --timeout requires a positive number of seconds, got: ${input.timeoutSec}`,
      "omp-verify cli run --help",
    );
  }
}

function copySeed(seed: string, scratchDir: string, callerCwd: string): void {
  const seedDir = resolve(callerCwd, seed);
  if (!existsSync(seedDir) || !statSync(seedDir).isDirectory()) {
    throw new VerifyError(
      "precondition",
      `Seed directory not found: ${seedDir}`,
      "Pass --seed a directory path",
    );
  }
  for (const entry of readdirSync(seedDir)) {
    cpSync(join(seedDir, entry), join(scratchDir, entry), { recursive: true });
  }
}

function snapshotIfPresent(dir: string): Manifest {
  try {
    return snapshot(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
}

function spawnChild(
  file: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    onSpawn: (pid: number) => void;
  },
): Promise<ChildOutcome> {
  const { promise, resolve, reject } = Promise.withResolvers<ChildOutcome>();
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let closed: { exitCode: number | null; signal: NodeJS.Signals | null } | null = null;
  let settled = false;
  const finish = (): void => {
    if (settled || closed === null) {
      return;
    }
    if (timedOut && killTimer !== undefined) {
      return;
    }
    settled = true;
    resolve({ ...closed, timedOut, stdout, stderr });
  };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", (error) => {
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
    reject(error);
  });
  child.once("spawn", () => {
    if (child.pid !== undefined) {
      try {
        opts.onSpawn(child.pid);
      } catch (error) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // process group already gone
        }
        reject(error);
        return;
      }
    }
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // process group already gone
        }
      }
      killTimer = setTimeout(() => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // process group already gone
          }
        }
        killTimer = undefined;
        finish();
      }, 2000);
    }, opts.timeoutMs);
  });
  child.once("close", (code, signal) => {
    clearTimeout(timeoutTimer);
    closed = { exitCode: code, signal };
    if (!timedOut) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    finish();
  });
  return promise;
}

export async function runCliCommand(input: CliRunInput, ctx: CommandContext): Promise<unknown> {
  validateInput(input);
  const envSet = parseEnvPairs(input.env);
  validatePassEnv(input.passEnv);
  const command = input.command;
  const root = runRoot(ctx.env);
  const runId = newRunId(new Date(), () => randomBytes(3).toString("hex"));
  const state = createRun(root, "cli", runId);
  const runDir = join(root, "runs", runId);
  const scratchDir = state.scratchDir;
  const evidenceDir = state.evidenceDir;

  if (input.seed !== null) {
    copySeed(input.seed, scratchDir, ctx.cwd);
  }

  const childEnv = scrubEnv(ctx.env, {
    home: scratchDir,
    tmpdir: scratchDir,
    pass: input.passEnv,
    set: envSet,
  });

  const before = snapshot(scratchDir);
  const startedAt = new Date().toISOString();
  appendEvent(evidenceDir, {
    type: "run_start",
    at: startedAt,
    runId,
    command,
    cwd: scratchDir,
  });

  const startedMs = Date.now();
  let file: string;
  let args: string[];
  if (input.pty) {
    const scriptPath = findScript(childEnv.PATH, scratchDir);
    const resolved = assertCommandFound(command, childEnv.PATH, scratchDir);
    file = scriptPath;
    args = ["-qfec", buildPtyCommand([resolved, ...command.slice(1)]), "/dev/null"];
  } else {
    file = command[0] ?? "";
    args = command.slice(1);
  }

  const commandEntry: { entry: RunState["pids"][number] | null } = { entry: null };
  let outcome: ChildOutcome;
  try {
    outcome = await spawnChild(file, args, {
      cwd: scratchDir,
      env: childEnv,
      timeoutMs: input.timeoutSec * 1000,
      onSpawn: (pid) => {
        const identity = procIdentity(pid);
        if (!identity.alive) {
          return;
        }
        const entry: RunState["pids"][number] = {
          pid,
          pgid: pid,
          role: "command",
          startTime: identity.startTime,
        };
        updateRunState(root, runId, (current) => ({
          ...current,
          pids: [...current.pids, entry],
        }));
        commandEntry.entry = entry;
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES") {
      throw new VerifyError(
        "precondition",
        `Command not found: ${command[0] ?? ""}`,
        COMMAND_FIX,
      );
    }
    throw error;
  }
  const recorded = commandEntry.entry;
  if (recorded !== null) {
    updateRunState(root, runId, (current) => ({
      ...current,
      pids: current.pids.filter(
        (entry) =>
          !(
            entry.pid === recorded.pid &&
            entry.pgid === recorded.pgid &&
            entry.role === recorded.role &&
            entry.startTime === recorded.startTime
          ),
      ),
    }));
  }
  const durationMs = Date.now() - startedMs;
  const endedAt = new Date().toISOString();
  const files = diff(before, snapshotIfPresent(scratchDir));

  appendEvent(evidenceDir, {
    type: "process_exit",
    at: endedAt,
    runId,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    durationMs,
  });
  appendEvent(evidenceDir, {
    type: "files",
    at: new Date().toISOString(),
    runId,
    ...files,
  });

  const data = {
    runId,
    runDir,
    evidenceDir,
    command,
    cwd: scratchDir,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    files,
    durationMs,
  };

  const assertions: Summary["assertions"] = [];
  let failure: VerifyError | null = null;

  if (outcome.timedOut) {
    assertions.push({
      name: "timeout",
      passed: false,
      detail: `exceeded ${input.timeoutSec}s`,
    });
    failure = new VerifyError(
      "check_failed",
      `Command timed out after ${input.timeoutSec}s`,
      "Pass a larger --timeout or make the command finish sooner",
      data,
    );
  } else if (input.expectExit !== null) {
    const matched = outcome.exitCode === input.expectExit;
    const actual = outcome.exitCode === null ? "null" : String(outcome.exitCode);
    assertions.push({
      name: "exitCode",
      passed: matched,
      detail: `expected ${input.expectExit}, actual ${actual}`,
    });
    if (!matched) {
      failure = new VerifyError(
        "check_failed",
        `Expected exit code ${input.expectExit} but actual exit code was ${actual}`,
        `Pass --expect-exit ${actual} or fix the command`,
        data,
      );
    }
  }

  const summary: Summary = {
    runId,
    driver: "cli",
    driverVersion: ctx.version,
    startedAt,
    endedAt,
    commands: [
      { command, exitCode: outcome.exitCode, timedOut: outcome.timedOut },
    ],
    assertions,
    passed: assertions.every((assertion) => assertion.passed),
    ompVersion: null,
    model: null,
    spendUsd: null,
  };
  writeSummary(evidenceDir, summary);

  if (failure !== null) {
    throw failure;
  }
  return data;
}
