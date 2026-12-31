import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VerifyError } from "../../core/errors.ts";
import { newRunId } from "../../core/run-id.ts";
import {
  createRun,
  runRoot,
  updateRunState,
  type RunState,
} from "../../core/run-store.ts";
import { resolveCaps } from "../../drivers/omp/caps.ts";
import { resolveMaxLogBytes } from "../../drivers/omp/log-limit.ts";
import { extensionStatus, resolveExtensions } from "../../drivers/omp/extensions.ts";
import { resolveSkills, copySkills, type SkillCopy, type SkillSpec } from "../../drivers/omp/skills.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import {
  ISOLATION_OVERLAY,
  ompArgs,
  ompEnv,
  profileName,
} from "../../drivers/omp/isolation.ts";
import { selectModel, type ListedModel } from "../../drivers/omp/model-select.ts";
import { resolveOmpBin } from "../../drivers/omp/omp-bin.ts";
import { readEvents, recordEvent } from "../../drivers/omp/record.ts";
import { procIdentity } from "../../drivers/process/proc-identity.ts";
import {
  killServer,
  newSession,
  tmuxAvailable,
  type TmuxTarget,
} from "../../drivers/tmux/tmux.ts";
import { register, type CommandContext, type ParsedArgs } from "../registry.ts";

const RUN_HOST_PATH = fileURLToPath(new URL("../../drivers/omp/run-host.ts", import.meta.url));
const RUN_HOST_CONFIG_ENV = "OMP_VERIFY_RUN_HOST_CONFIG";
const SOCKET_PATH_LIMIT = 107;
const VERSION_TIMEOUT_MS = 10000;

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export function checkOmpVersion(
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

function repoRootFor(configPath: string): string {
  const fallback = dirname(configPath);
  let current = fallback;
  while (true) {
    if (existsSync(join(current, ".omp"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return fallback;
    }
    current = parent;
  }
}

function startupExtensionErrors(
  evidenceDir: string,
): { extensionPath: string; error: string }[] {
  const frames: Record<string, unknown>[] = [];
  for (const event of readEvents(evidenceDir)) {
    if (event.type !== "rpc_out") {
      continue;
    }
    const frame = event.frame;
    if (typeof frame === "object" && frame !== null && !Array.isArray(frame)) {
      frames.push(frame as Record<string, unknown>);
    }
  }
  const readyIndex = frames.findIndex((frame) => frame.type === "ready");
  if (readyIndex === -1) {
    return [];
  }
  const negotiateIndex = frames.findIndex(
    (frame, index) =>
      index > readyIndex &&
      frame.type === "response" &&
      frame.command === "negotiate_protocol",
  );
  const end = negotiateIndex === -1 ? frames.length : negotiateIndex + 1;
  const errors: { extensionPath: string; error: string }[] = [];
  for (const frame of frames.slice(readyIndex + 1, end)) {
    if (frame.type !== "extension_error") {
      continue;
    }
    errors.push({
      extensionPath:
        typeof frame.extensionPath === "string" ? frame.extensionPath : "",
      error: typeof frame.error === "string" ? frame.error : "",
    });
  }
  return errors;
}

function copySkillsForRun(
  specs: SkillSpec[],
  scratchDir: string,
  runId: string,
): SkillCopy[] {
  try {
    return copySkills(specs, scratchDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new VerifyError("precondition", message, `omp-verify cleanup --run ${runId}`);
  }
}

function writeIsolationOverlay(runDir: string, runId: string): string {
  const overlayPath = resolve(runDir, "omp-isolation.yml");
  try {
    writeFileSync(overlayPath, ISOLATION_OVERLAY);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new VerifyError(
      "precondition",
      `Failed to write isolation overlay ${overlayPath}: ${message}`,
      `omp-verify cleanup --run ${runId}`,
    );
  }
  return overlayPath;
}

function procPgid(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commEnd = stat.lastIndexOf(")");
    if (commEnd === -1) {
      return pid;
    }
    const fields = stat.slice(commEnd + 2).split(" ");
    const pgid = Number(fields[2]);
    return Number.isInteger(pgid) && pgid > 0 ? pgid : pid;
  } catch {
    return pid;
  }
}

async function launchTmuxLane(
  args: ParsedArgs,
  ctx: CommandContext,
  root: string,
  runId: string,
): Promise<unknown> {
  const cols = typeof args.options["--cols"] === "number" ? args.options["--cols"] : 200;
  const rows = typeof args.options["--rows"] === "number" ? args.options["--rows"] : 50;
  if (!Number.isInteger(cols) || cols <= 0) {
    throw new VerifyError(
      "usage",
      `--cols must be a positive integer, got: ${cols}`,
      "omp-verify omp launch --help",
    );
  }
  if (!Number.isInteger(rows) || rows <= 0) {
    throw new VerifyError(
      "usage",
      `--rows must be a positive integer, got: ${rows}`,
      "omp-verify omp launch --help",
    );
  }
  if (tmuxAvailable() === null) {
    throw new VerifyError(
      "precondition",
      "tmux is not available: tmux -V failed",
      "install tmux (apt install tmux)",
    );
  }

  const rawExtensions = args.options["--extension"];
  const extensionOptions = Array.isArray(rawExtensions)
    ? rawExtensions.filter((value): value is string => typeof value === "string")
    : [];
  const configExtensionInput =
    ctx.config !== null && ctx.configPath !== null
      ? {
          paths: ctx.config.launch?.extensions ?? [],
          repoRoot: repoRootFor(ctx.configPath),
          configPath: ctx.configPath,
        }
      : null;
  const extensionSpecs = resolveExtensions({
    options: extensionOptions,
    cwd: ctx.cwd,
    config: configExtensionInput,
  });
  const rawSkills = args.options["--skill"];
  const skillOptions = Array.isArray(rawSkills)
    ? rawSkills.filter((value): value is string => typeof value === "string")
    : [];
  const configSkillInput =
    ctx.config !== null && ctx.configPath !== null
      ? {
          paths: ctx.config.launch?.skills ?? [],
          repoRoot: repoRootFor(ctx.configPath),
          configPath: ctx.configPath,
        }
      : null;
  const skillSpecs = resolveSkills({
    options: skillOptions,
    cwd: ctx.cwd,
    config: configSkillInput,
  });

  const caps = resolveCaps(
    {
      maxCost: args.options["--max-cost"],
      maxTime: args.options["--max-time"],
    },
    ctx.config !== null && ctx.configPath !== null
      ? {
          maxCostUsd: ctx.config.launch?.maxCostUsd,
          maxTimeSec: ctx.config.launch?.maxTimeSec,
          path: ctx.configPath,
        }
      : null,
  );
  // No run host stores frames on this lane; the value is only validated.
  resolveMaxLogBytes(
    ctx.config !== null && ctx.configPath !== null
      ? { maxLogBytes: ctx.config.launch?.maxLogBytes, path: ctx.configPath }
      : null,
  );
  const ompBinOption =
    typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
  const ompBin = resolveOmpBin(ompBinOption, ctx.env);
  const ompVersion = await checkOmpVersion(ompBin, ctx.env);

  const optionModel =
    typeof args.options["--model"] === "string" ? args.options["--model"] : null;
  const optionThinking =
    typeof args.options["--thinking"] === "string" ? args.options["--thinking"] : null;
  const configModel =
    typeof ctx.config?.launch?.model === "string" ? ctx.config.launch.model : null;
  const configThinking =
    typeof ctx.config?.launch?.thinking === "string" ? ctx.config.launch.thinking : null;
  const model = optionModel ?? configModel ?? "haiku";
  const thinking = optionThinking ?? configThinking ?? "high";

  const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
  const profilesDir =
    configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
      ? configuredProfilesDir
      : join(homedir(), ".omp", "profiles");
  const profile = join(profilesDir, profileName(runId));

  const state = createRun(root, "omp", runId);
  const scratchDir = state.scratchDir;
  const skillCopies = copySkillsForRun(skillSpecs, scratchDir, runId);
  const overlayPath = writeIsolationOverlay(dirname(scratchDir), runId);
  const extensions = extensionSpecs.map((spec) => spec.path);
  const ompArguments = ompArgs({
    runId,
    scratchDir,
    overlayPath,
    extensions,
    maxCostUsd: caps.maxCostUsd,
    maxTimeSec: caps.maxTimeSec,
    lane: "tmux",
    model,
    thinking,
  });
  const target: TmuxTarget = { socket: `omp-verify-${runId}`, window: runId };
  let panePid: number;
  try {
    const started = newSession(target, {
      cwd: scratchDir,
      env: ompEnv(ctx.env, runId),
      cols,
      rows,
      command: [ompBin, ...ompArguments],
    });
    panePid = started.panePid;
  } catch (error) {
    try {
      killServer(target.socket);
    } catch {
      // The server never started; nothing left to kill.
    }
    throw error;
  }

  const pgid = procPgid(panePid);
  const identity = procIdentity(panePid);
  const pidEntry: RunState["pids"][number] = { pid: panePid, pgid, role: "omp" };
  if (identity.alive) {
    pidEntry.startTime = identity.startTime;
  }
  const ompState: NonNullable<RunState["omp"]> = {
    lane: "tmux",
    bin: ompBin,
    version: ompVersion,
    args: ompArguments,
    profileName: profileName(runId),
    socket: null,
    extensions: extensionStatus(extensionSpecs, []).extensions,
    skills: skillCopies,
    caps,
  };
  const written = updateRunState(root, runId, (current) => ({
    ...current,
    profile,
    tmux: target,
    pids: [...current.pids, pidEntry],
    omp: ompState,
  }));
  state.profile = written.profile;
  state.tmux = written.tmux;
  state.pids = written.pids;
  state.omp = written.omp;
  await recordEvent(root, state, { type: "skills", skills: skillCopies });

  return {
    runId,
    lane: "tmux",
    tmux: { socket: target.socket, window: target.window },
    profile,
    scratchDir,
    evidenceDir: state.evidenceDir,
    pids: [{ pid: panePid, pgid, role: "omp" }],
    ompArgs: ompArguments,
    skills: skillCopies,
  };
}

function recordedPidEntry(
  pid: number,
  role: string,
): RunState["pids"][number] {
  const identity = procIdentity(pid);
  return {
    pid,
    pgid: pid,
    role,
    ...(identity.alive ? { startTime: identity.startTime } : {}),
  };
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
  summary:
    "Launch an isolated omp under a detached run host and wait for protocol negotiation; data.model is {provider, id, thinkingLevel, source}.",
  options: [
    {
      name: "--omp-bin",
      type: "string",
      default: null,
      description: "Path to the omp executable (defaults to OMP_VERIFY_OMP_BIN, then omp on PATH)",
    },
    {
      name: "--model",
      type: "string",
      default: null,
      description: "Model to drive with as <provider>/<id> (defaults to launch.model from repo config, else the listed Claude Haiku at high thinking)",
    },
    {
      name: "--thinking",
      type: "string",
      default: null,
      description: "Thinking level passed to set_model (defaults to launch.thinking from repo config, else high)",
    },
    {
      name: "--extension",
      type: "string[]",
      default: [],
      description:
        "Extension directory or file to load into the isolated omp (repeatable; relative paths resolve against the working directory)",
    },
    {
      name: "--skill",
      type: "string[]",
      default: [],
      description:
        "Skill directory under test to copy into the scratch project's .omp/skills/ (repeatable)",
    },
    {
      name: "--max-cost",
      type: "number",
      default: null,
      description:
        "Maximum spend in USD (defaults to launch.maxCostUsd from repo config, else USD 0.5); the in-flight request can overshoot the spend cap",
    },
    {
      name: "--max-time",
      type: "number",
      default: null,
      description:
        "Maximum wall-clock seconds (defaults to launch.maxTimeSec from repo config, else 600 s); the run host stops omp at maxTimeSec + 30 s grace",
    },
    {
      name: "--lane",
      type: "string",
      default: "rpc",
      description:
        "Driver lane: rpc drives omp over the protocol behind a detached run host; tmux runs omp's terminal UI in a dedicated detached tmux server and window (no run host, so no wall-clock backstop; omp's own --max-time and cleanup bound it)",
    },
    {
      name: "--cols",
      type: "number",
      default: 200,
      description: "tmux lane: pane width in columns",
    },
    {
      name: "--rows",
      type: "number",
      default: 50,
      description: "tmux lane: pane height in rows",
    },
    {
      name: "--startup-timeout",
      type: "number",
      default: 30,
      description: "Seconds allowed for the omp ready frame and protocol negotiation",
    },
  ],
  examples: [
    "omp-verify omp launch --extension ./my-extension",
    "omp-verify omp launch --omp-bin /path/to/omp",
    "omp-verify omp launch --max-cost 0.25 --max-time 120 --startup-timeout 10",
  ],
  async run(args, ctx) {
    const root = runRoot(ctx.env);
    const runId = newRunId(new Date(), () => randomBytes(3).toString("hex"));
    const lane =
      typeof args.options["--lane"] === "string" ? args.options["--lane"] : "rpc";
    if (lane !== "rpc" && lane !== "tmux") {
      throw new VerifyError(
        "usage",
        `Unknown --lane value: ${lane}; expected rpc or tmux`,
        "omp-verify omp launch --help",
      );
    }
    if (lane === "tmux") {
      return await launchTmuxLane(args, ctx, root, runId);
    }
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

    const rawExtensions = args.options["--extension"];
    const extensionOptions = Array.isArray(rawExtensions)
      ? rawExtensions.filter((value): value is string => typeof value === "string")
      : [];
    const configExtensionInput =
      ctx.config !== null && ctx.configPath !== null
        ? {
            paths: ctx.config.launch?.extensions ?? [],
            repoRoot: repoRootFor(ctx.configPath),
            configPath: ctx.configPath,
          }
        : null;
    const extensionSpecs = resolveExtensions({
      options: extensionOptions,
      cwd: ctx.cwd,
      config: configExtensionInput,
    });
    const rawSkills = args.options["--skill"];
    const skillOptions = Array.isArray(rawSkills)
      ? rawSkills.filter((value): value is string => typeof value === "string")
      : [];
    const configSkillInput =
      ctx.config !== null && ctx.configPath !== null
        ? {
            paths: ctx.config.launch?.skills ?? [],
            repoRoot: repoRootFor(ctx.configPath),
            configPath: ctx.configPath,
          }
        : null;
    const skillSpecs = resolveSkills({
      options: skillOptions,
      cwd: ctx.cwd,
      config: configSkillInput,
    });

    const caps = resolveCaps(
      {
        maxCost: args.options["--max-cost"],
        maxTime: args.options["--max-time"],
      },
      ctx.config !== null && ctx.configPath !== null
        ? {
            maxCostUsd: ctx.config.launch?.maxCostUsd,
            maxTimeSec: ctx.config.launch?.maxTimeSec,
            path: ctx.configPath,
          }
        : null,
    );
    const maxLogBytes = resolveMaxLogBytes(
      ctx.config !== null && ctx.configPath !== null
        ? { maxLogBytes: ctx.config.launch?.maxLogBytes, path: ctx.configPath }
        : null,
    );
    const ompBinOption =
      typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
    const ompBin = resolveOmpBin(ompBinOption, ctx.env);
    const ompVersion = await checkOmpVersion(ompBin, ctx.env);

    const startupTimeoutOpt =
      typeof args.options["--startup-timeout"] === "number"
        ? args.options["--startup-timeout"]
        : 30;
    const maxCostUsd = caps.maxCostUsd;
    const maxTimeSec = caps.maxTimeSec;
    const extensions = extensionSpecs.map((spec) => spec.path);
    const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
    const profilesDir =
      configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
        ? configuredProfilesDir
        : join(homedir(), ".omp", "profiles");
    const profile = join(profilesDir, profileName(runId));

    const state = createRun(root, "omp", runId);
    const withProfile = updateRunState(root, runId, (current) => ({
      ...current,
      profile,
    }));
    state.profile = withProfile.profile;
    state.pids = withProfile.pids;

    const scratchDir = state.scratchDir;
    const skillCopies = copySkillsForRun(skillSpecs, scratchDir, runId);
    const overlayPath = writeIsolationOverlay(runDir, runId);
    const ompArguments = ompArgs({
      runId,
      scratchDir,
      overlayPath,
      extensions,
      maxCostUsd,
      maxTimeSec,
      lane: "rpc",
    });
    const hostConfig = JSON.stringify({
      ompBin,
      args: ompArguments,
      caps,
      maxLogBytes,
    });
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
    const hostEntry = recordedPidEntry(hostPid, "host");
    const withHost = updateRunState(root, runId, (current) => ({
      ...current,
      pids: [...current.pids, hostEntry],
    }));
    state.pids = withHost.pids;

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
              const ompEntry = recordedPidEntry(ompPid, "omp");
              const status = extensionStatus(
                extensionSpecs,
                startupExtensionErrors(state.evidenceDir),
              );
              const modelsResponse = await hostRequest(socketPath, {
                op: "rpc",
                command: { type: "get_available_models" },
                timeoutMs: Math.max(1, deadline - Date.now()),
              });
              if (!modelsResponse.ok) {
                throw new VerifyError(
                  "precondition",
                  `omp get_available_models failed: ${modelsResponse.message}`,
                  "omp-verify doctor",
                );
              }
              let modelsFrame: Record<string, unknown> | null = null;
              if (
                typeof modelsResponse.data === "object" &&
                modelsResponse.data !== null &&
                !Array.isArray(modelsResponse.data)
              ) {
                modelsFrame = modelsResponse.data as Record<string, unknown>;
              }
              if (modelsFrame === null || modelsFrame.success !== true) {
                const ompError =
                  modelsFrame !== null && typeof modelsFrame.error === "string"
                    ? modelsFrame.error
                    : "failed";
                throw new VerifyError(
                  "precondition",
                  `omp get_available_models failed: ${ompError}`,
                  "omp-verify doctor",
                );
              }
              const modelsData = modelsFrame.data;
              let rawModels: unknown[] | null = null;
              if (
                typeof modelsData === "object" &&
                modelsData !== null &&
                !Array.isArray(modelsData)
              ) {
                const modelsDataRecord = modelsData as Record<string, unknown>;
                if (Array.isArray(modelsDataRecord.models)) {
                  rawModels = modelsDataRecord.models;
                }
              }
              if (rawModels === null) {
                throw new VerifyError(
                  "precondition",
                  "omp get_available_models returned no models list",
                  "omp-verify doctor",
                );
              }
              const listed: ListedModel[] = [];
              for (const row of rawModels) {
                if (
                  typeof row === "object" &&
                  row !== null &&
                  !Array.isArray(row)
                ) {
                  const rowRecord = row as Record<string, unknown>;
                  if (
                    typeof rowRecord.provider === "string" &&
                    typeof rowRecord.id === "string"
                  ) {
                    const model: ListedModel = {
                      provider: rowRecord.provider,
                      id: rowRecord.id,
                    };
                    if (typeof rowRecord.name === "string") {
                      model.name = rowRecord.name;
                    }
                    if (typeof rowRecord.reasoning === "boolean") {
                      model.reasoning = rowRecord.reasoning;
                    }
                    if ("thinking" in rowRecord) {
                      model.thinking = rowRecord.thinking;
                    }
                    listed.push(model);
                  }
                }
              }
              const optionModel =
                typeof args.options["--model"] === "string"
                  ? args.options["--model"]
                  : null;
              const optionThinking =
                typeof args.options["--thinking"] === "string"
                  ? args.options["--thinking"]
                  : null;
              const configModel =
                typeof ctx.config?.launch?.model === "string"
                  ? ctx.config.launch.model
                  : null;
              const configThinking =
                typeof ctx.config?.launch?.thinking === "string"
                  ? ctx.config.launch.thinking
                  : null;
              const requestModel = optionModel ?? configModel;
              const modelSource =
                optionModel !== null
                  ? "option"
                  : configModel !== null
                    ? "config"
                    : null;
              const thinking = optionThinking ?? configThinking ?? "high";
              const choice = selectModel(
                listed,
                {
                  model: requestModel,
                  modelSource,
                  thinking,
                },
                { profileName: profileName(runId), configPath: ctx.configPath },
              );
              const setResponse = await hostRequest(socketPath, {
                op: "rpc",
                command: {
                  type: "set_model",
                  provider: choice.provider,
                  modelId: choice.id,
                  thinkingLevel: choice.thinkingLevel,
                },
                timeoutMs: Math.max(1, deadline - Date.now()),
              });
              if (!setResponse.ok) {
                throw new VerifyError(
                  "precondition",
                  `omp refused model ${choice.provider}/${choice.id}: ${setResponse.message}`,
                  "pick one of the listed models in --model or launch.model",
                );
              }
              let setFrame: Record<string, unknown> | null = null;
              if (
                typeof setResponse.data === "object" &&
                setResponse.data !== null &&
                !Array.isArray(setResponse.data)
              ) {
                setFrame = setResponse.data as Record<string, unknown>;
              }
              if (setFrame === null || setFrame.success !== true) {
                const ompError =
                  setFrame !== null && typeof setFrame.error === "string"
                    ? setFrame.error
                    : "failed";
                throw new VerifyError(
                  "precondition",
                  `omp refused model ${choice.provider}/${choice.id}: ${ompError}`,
                  "pick one of the listed models in --model or launch.model",
                );
              }
              const model = {
                provider: choice.provider,
                id: choice.id,
                thinkingLevel: choice.thinkingLevel,
                source: choice.source,
              };
              const ompState: NonNullable<RunState["omp"]> = {
                lane: "rpc",
                bin: ompBin,
                version: ompVersion,
                args: ompArguments,
                profileName: profileName(runId),
                socket: socketPath,
                extensions: status.extensions,
                skills: skillCopies,
                caps,
                maxLogBytes,
                model,
              };
              const withOmp = updateRunState(root, runId, (current) => ({
                ...current,
                pids: [...current.pids, ompEntry],
                omp: ompState,
              }));
              state.pids = withOmp.pids;
              state.omp = withOmp.omp;
              const extensionsRecord = await hostRequest(socketPath, {
                op: "record",
                event: {
                  type: "extensions",
                  extensions: status.extensions,
                  unexpected: status.unexpected,
                },
              });
              if (!extensionsRecord.ok) {
                throw new VerifyError(
                  "precondition",
                  `Run host failed to record extension status: ${extensionsRecord.message}`,
                  "omp-verify doctor",
                );
              }
              const skillsRecord = await hostRequest(socketPath, {
                op: "record",
                event: { type: "skills", skills: skillCopies },
              });
              if (!skillsRecord.ok) {
                throw new VerifyError(
                  "precondition",
                  `Run host failed to record skill copies: ${skillsRecord.message}`,
                  "omp-verify doctor",
                );
              }
              const modelRecord = await hostRequest(socketPath, {
                op: "record",
                event: {
                  type: "model_selected",
                  provider: model.provider,
                  id: model.id,
                  thinkingLevel: model.thinkingLevel,
                  source: model.source,
                },
              });
              if (!modelRecord.ok) {
                throw new VerifyError(
                  "precondition",
                  `Run host failed to record model selection: ${modelRecord.message}`,
                  "omp-verify doctor",
                );
              }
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
                extensions: status.extensions,
                unexpected: status.unexpected,
                skills: skillCopies,
                caps,
                maxLogBytes,
                model,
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
