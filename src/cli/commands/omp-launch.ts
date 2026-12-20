import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VerifyError } from "../../core/errors.ts";
import { newRunId } from "../../core/run-id.ts";
import {
  createRun,
  runRoot,
  writeRunState,
  type RunState,
} from "../../core/run-store.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { ompArgs, profileName } from "../../drivers/omp/isolation.ts";
import { resolveOmpBin } from "../../drivers/omp/omp-bin.ts";
import { recordEvent } from "../../drivers/omp/record.ts";
import { procIdentity } from "../../drivers/process/proc-identity.ts";
import { register } from "../registry.ts";

const RUN_HOST_PATH = fileURLToPath(new URL("../../drivers/omp/run-host.ts", import.meta.url));
const RUN_HOST_CONFIG_ENV = "OMP_VERIFY_RUN_HOST_CONFIG";
const SOCKET_PATH_LIMIT = 107;
const VERSION_TIMEOUT_MS = 10000;

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function checkOmpVersion(
  bin: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(bin, ["--version"], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  const finish = (error: VerifyError | null, version = ""): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    if (error !== null) {
      reject(error);
      return;
    }
    resolve(version);
  };
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    finish(
      new VerifyError(
        "precondition",
        `omp binary ${bin} --version timed out after ${VERSION_TIMEOUT_MS / 1000}s`,
        "omp-verify doctor",
      ),
    );
  }, VERSION_TIMEOUT_MS);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.on("error", (error) => {
    finish(
      new VerifyError(
        "precondition",
        `omp binary ${bin} failed to run --version: ${error.message}`,
        "omp-verify doctor",
      ),
    );
  });
  child.on("close", (code) => {
    if (code !== 0) {
      const detail = stderr.trim();
      finish(
        new VerifyError(
          "precondition",
          `omp binary ${bin} --version exited with code ${code ?? "null"}${detail.length > 0 ? `: ${detail}` : ""}`,
          "omp-verify doctor",
        ),
      );
      return;
    }
    const version =
      stdout
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .pop()
        ?.trim() ?? "";
    if (version.length === 0) {
      finish(
        new VerifyError(
          "precondition",
          `omp binary ${bin} --version printed no version`,
          "omp-verify doctor",
        ),
      );
      return;
    }
    finish(null, version);
  });
  return promise;
}

function addRecordedPid(state: RunState, pid: number, role: string): void {
  const identity = procIdentity(pid);
  state.pids.push({
    pid,
    pgid: pid,
    role,
    ...(identity.alive ? { startTime: identity.startTime } : {}),
  });
}

async function terminateProcessGroups(pids: number[]): Promise<void> {
  const unique = [...new Set(pids)];
  for (const pid of unique) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Process group already gone.
    }
  }
  const termDeadline = Date.now() + 500;
  while (Date.now() < termDeadline && unique.some((pid) => procIdentity(pid).alive)) {
    await delay(10);
  }
  for (const pid of unique) {
    if (procIdentity(pid).alive) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process group already gone.
      }
    }
  }
  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline && unique.some((pid) => procIdentity(pid).alive)) {
    await delay(10);
  }
}

register({
  path: ["omp", "launch"],
  summary: "Launch an isolated omp under a detached run host and wait for protocol negotiation.",
  options: [
    {
      name: "--omp-bin",
      type: "string",
      default: null,
      description: "Path to the omp executable (defaults to OMP_VERIFY_OMP_BIN, then omp on PATH)",
    },
    {
      name: "--max-cost",
      type: "number",
      default: null,
      description: "Maximum spend in USD (defaults to launch.maxCostUsd from repo config, else 0.5)",
    },
    {
      name: "--max-time",
      type: "number",
      default: null,
      description: "Maximum wall-clock seconds (defaults to launch.maxTimeSec from repo config, else 600)",
    },
    {
      name: "--startup-timeout",
      type: "number",
      default: 30,
      description: "Seconds allowed for the omp ready frame and protocol negotiation",
    },
  ],
  examples: [
    "omp-verify omp launch --omp-bin /path/to/omp",
    "omp-verify omp launch --max-cost 0.25 --max-time 120 --startup-timeout 10",
  ],
  async run(args, ctx) {
    const root = runRoot(ctx.env);
    const runId = newRunId(new Date(), () => randomBytes(3).toString("hex"));
    const runDir = join(root, "runs", runId);
    const socketPath = join(runDir, "host.sock");
    const socketBytes = Buffer.byteLength(socketPath);
    if (socketBytes > SOCKET_PATH_LIMIT) {
      throw new VerifyError(
        "precondition",
        `Socket path is ${socketBytes} bytes (max ${SOCKET_PATH_LIMIT}): ${socketPath}`,
        "set OMP_VERIFY_HOME to a shorter directory",
      );
    }

    const ompBinOption =
      typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
    const ompBin = resolveOmpBin(ompBinOption, ctx.env);
    const ompVersion = await checkOmpVersion(ompBin, ctx.env);

    const maxCostOpt =
      typeof args.options["--max-cost"] === "number" ? args.options["--max-cost"] : null;
    const maxTimeOpt =
      typeof args.options["--max-time"] === "number" ? args.options["--max-time"] : null;
    const startupTimeoutOpt =
      typeof args.options["--startup-timeout"] === "number"
        ? args.options["--startup-timeout"]
        : 30;
    const maxCostUsd = maxCostOpt ?? ctx.config?.launch?.maxCostUsd ?? 0.5;
    const maxTimeSec = maxTimeOpt ?? ctx.config?.launch?.maxTimeSec ?? 600;
    const extensions = ctx.config?.launch?.extensions ?? [];
    const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
    const profilesDir =
      configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
        ? configuredProfilesDir
        : join(homedir(), ".omp", "profiles");
    const profile = join(profilesDir, profileName(runId));

    const state = createRun(root, "omp", runId);
    state.profile = profile;
    writeRunState(root, state);

    const scratchDir = state.scratchDir;
    const ompArguments = ompArgs({
      runId,
      scratchDir,
      extensions,
      maxCostUsd,
      maxTimeSec,
      lane: "rpc",
    });
    const hostConfig = JSON.stringify({ ompBin, args: ompArguments });
    const hostChild = spawn(
      process.execPath,
      [...process.execArgv, RUN_HOST_PATH, root, runId],
      {
        detached: true,
        stdio: "ignore",
        env: { ...ctx.env, [RUN_HOST_CONFIG_ENV]: hostConfig },
      },
    );
    hostChild.unref();
    const hostPid = hostChild.pid;
    if (hostPid === undefined) {
      throw new VerifyError(
        "precondition",
        "Failed to spawn the detached run host",
        "omp-verify doctor",
      );
    }
    addRecordedPid(state, hostPid, "host");
    writeRunState(root, state);

    const startupTimeoutSec = startupTimeoutOpt;
    const startedAt = Date.now();
    const deadline = startedAt + startupTimeoutSec * 1000;
    let lastOmpPid: number | null = null;

    try {
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        const response = await hostRequest(socketPath, { op: "status" });
        if (response.ok) {
          const raw = response.data;
          if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const status = raw as Record<string, unknown>;
            if (typeof status.ompPid === "number") {
              lastOmpPid = status.ompPid;
            }
            if (status.ready === true) {
              const ompPid = lastOmpPid;
              if (ompPid === null) {
                throw new VerifyError(
                  "precondition",
                  "Run host reported ready without an omp pid",
                  "omp-verify doctor",
                );
              }
              addRecordedPid(state, ompPid, "omp");
              state.omp = {
                lane: "rpc",
                bin: ompBin,
                version: ompVersion,
                args: ompArguments,
                profileName: profileName(runId),
                socket: socketPath,
                extensions,
              };
              writeRunState(root, state);
              return {
                runId,
                runDir,
                evidenceDir: state.evidenceDir,
                scratchDir,
                profile,
                socket: socketPath,
                ompVersion,
                pids: state.pids.map((entry) => ({
                  pid: entry.pid,
                  pgid: entry.pgid,
                  role: entry.role,
                })),
                ompArgs: ompArguments,
                protocolVersion: 2,
              };
            }
            if (status.state === "exited" && status.ready !== true) {
              const exitInfo =
                typeof status.ompExit === "object" && status.ompExit !== null
                  ? (status.ompExit as Record<string, unknown>)
                  : {};
              const tail = Array.isArray(status.stderrTail)
                ? status.stderrTail
                    .filter((line): line is string => typeof line === "string")
                    .slice(-20)
                : [];
              const code = typeof exitInfo.code === "number" ? exitInfo.code : null;
              const signal = typeof exitInfo.signal === "string" ? exitInfo.signal : null;
              throw new VerifyError(
                "precondition",
                `omp exited before ready with code ${code ?? "null"}${signal === null ? "" : ` (signal ${signal})`}${tail.length > 0 ? `\n${tail.join("\n")}` : ""}`,
                "omp-verify doctor",
              );
            }
            if (typeof status.negotiationError === "object" && status.negotiationError !== null) {
              const failure = status.negotiationError as Record<string, unknown>;
              const command =
                typeof failure.command === "string" ? failure.command : "negotiation";
              const error = typeof failure.error === "string" ? failure.error : "failed";
              throw new VerifyError(
                "precondition",
                `omp ${command} failed: ${error}`,
                "omp-verify doctor",
              );
            }
          }
        } else if (hostChild.exitCode !== null) {
          throw new VerifyError(
            "precondition",
            `Run host exited with code ${hostChild.exitCode} before omp was ready`,
            "omp-verify doctor",
          );
        }
        const wait = Math.min(25, Math.max(1, deadline - Date.now()));
        await delay(wait);
      }

      const recordResponse = await hostRequest(socketPath, {
        op: "record",
        event: { type: "startup_timeout" },
      });
      if (!recordResponse.ok) {
        await recordEvent(root, state, { type: "startup_timeout" });
      }
      throw new VerifyError(
        "precondition",
        `omp did not become ready within ${startupTimeoutSec}s`,
        "omp-verify doctor",
      );
    } catch (error) {
      await terminateProcessGroups([hostPid, ...(lastOmpPid === null ? [] : [lastOmpPid])]);
      throw error;
    }
  },
});
