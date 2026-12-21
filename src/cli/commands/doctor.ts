import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VerifyError } from "../../core/errors.ts";
import { runRoot, type RunState } from "../../core/run-store.ts";
import {
  describeUndiscovered,
  hostChecks,
  runChecks,
  type SkillDiscovery,
} from "../../drivers/omp/doctor-checks.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { resolveOmpBin } from "../../drivers/omp/omp-bin.ts";
import { loadOmpRun } from "../../drivers/omp/record.ts";
import { procIdentity } from "../../drivers/process/proc-identity.ts";
import { register } from "../registry.ts";
import { checkOmpVersion } from "./omp-launch.ts";

function roleAlive(state: RunState, role: string): boolean {
  const entry = state.pids.find((candidate) => candidate.role === role);
  if (entry === undefined) {
    return false;
  }
  const identity = procIdentity(entry.pid);
  if (!identity.alive) {
    return false;
  }
  if (entry.startTime !== undefined && identity.startTime !== entry.startTime) {
    return false;
  }
  return true;
}

function readEnginesNode(): string {
  const pkgPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
  const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const pkg = parsed as Record<string, unknown>;
    const engines = pkg.engines;
    if (
      typeof engines === "object" &&
      engines !== null &&
      !Array.isArray(engines)
    ) {
      const enginesRecord = engines as Record<string, unknown>;
      if (typeof enginesRecord.node === "string") {
        return enginesRecord.node;
      }
    }
  }
  throw new Error(`package.json at ${pkgPath} has no engines.node string`);
}

function isResponseTimeout(context: unknown): boolean {
  return (
    typeof context === "object" &&
    context !== null &&
    !Array.isArray(context) &&
    (context as Record<string, unknown>).responseTimeout === true
  );
}

function probeTmuxVersion(env: NodeJS.ProcessEnv): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const child = spawn("tmux", ["-V"], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let stdout = "";
  let settled = false;
  const finish = (value: string | null): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    resolve(value);
  };
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    finish(null);
  }, 10000);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.on("error", () => finish(null));
  child.on("close", (code) => {
    if (code !== 0) {
      finish(null);
      return;
    }
    const text = stdout.trim();
    finish(text.length > 0 ? text : null);
  });
  return promise;
}

register({
  path: ["doctor"],
  summary:
    "Check host prerequisites or report a run's omp model {provider, id, thinkingLevel} and isolation.",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to inspect; omit to check host prerequisites only",
    },
    {
      name: "--omp-bin",
      type: "string",
      default: null,
      description: "Path to the omp executable (defaults to OMP_VERIFY_OMP_BIN, then omp on PATH)",
    },
  ],
  examples: [
    "omp-verify doctor",
    "omp-verify doctor --run ov-20260101T000000-abcdef",
    "omp-verify doctor --omp-bin /path/to/omp",
  ],
  async run(args, ctx) {
    const runId = typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    const root = runRoot(ctx.env);
    const configuredProfilesDir = ctx.env.OMP_VERIFY_PROFILES_DIR;
    const profilesDir =
      configuredProfilesDir !== undefined && configuredProfilesDir.length > 0
        ? configuredProfilesDir
        : join(homedir(), ".omp", "profiles");
    if (runId === null) {
      const ompBinOption =
        typeof args.options["--omp-bin"] === "string" ? args.options["--omp-bin"] : null;
      let bin: string | null = null;
      let ompBinIssue: { detail: string; fix: string } | null = null;
      try {
        bin = resolveOmpBin(ompBinOption, ctx.env);
      } catch (error) {
        if (error instanceof VerifyError) {
          ompBinIssue = { detail: error.message, fix: error.fix };
        } else {
          throw error;
        }
      }
      const checks = await hostChecks(
        {
          ompVersion: async (resolved) => {
            try {
              const version = await checkOmpVersion(resolved, ctx.env);
              return { ok: true, version };
            } catch (error) {
              if (
                error instanceof VerifyError &&
                error.message.includes("--version timed out")
              ) {
                return { ok: false, error: "timed out" };
              }
              return {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          },
          tmuxVersion: () => probeTmuxVersion(ctx.env),
          nodeVersion: process.versions.node,
          enginesNode: readEnginesNode(),
          ompBinIssue,
        },
        bin,
      );
      const failed = checks.filter((check) => check.required && !check.ok);
      if (failed.length > 0) {
        const names = failed.map((check) => check.name).join(", ");
        throw new VerifyError(
          "check_failed",
          `doctor: failed checks: ${names}`,
          failed[0]?.fix ?? "omp-verify doctor",
          { checks },
        );
      }
      return { checks };
    }
    const state = loadOmpRun(root, runId, ["rpc"]);
    const omp = state.omp;
    if (omp === undefined) {
      throw new VerifyError(
        "precondition",
        `Run ${runId} has no omp state recorded`,
        "omp-verify evidence --run " + runId,
      );
    }
    const hostAlive = roleAlive(state, "host");
    const ompAlive = roleAlive(state, "omp");
    let model: { provider: string; id: string; thinkingLevel: string } | null = null;
    let sessionFile: string | null = null;
    let getStateCheck: { ok: boolean; detail: string } | null = null;
    if (hostAlive) {
      if (omp.socket === null) {
        getStateCheck = { ok: false, detail: "Run host has no socket recorded" };
      } else {
        const response = await hostRequest(omp.socket, {
          op: "rpc",
          command: { type: "get_state" },
          timeoutMs: 10000,
        });
        if (!response.ok) {
          getStateCheck = { ok: false, detail: response.message };
        } else {
          let frame: Record<string, unknown> | null = null;
          if (
            typeof response.data === "object" &&
            response.data !== null &&
            !Array.isArray(response.data)
          ) {
            frame = response.data as Record<string, unknown>;
          }
          if (frame === null) {
            getStateCheck = { ok: false, detail: "Invalid get_state response" };
          } else if (frame.success !== true) {
            const ompError =
              typeof frame.error === "string" && frame.error.length > 0
                ? frame.error
                : "get_state failed";
            getStateCheck = { ok: false, detail: ompError };
          } else {
            const stateData = frame.data;
            let parsedModel: {
              provider: string;
              id: string;
              thinkingLevel: string;
            } | null = null;
            let parsedSessionFile: string | null = null;
            if (
              typeof stateData === "object" &&
              stateData !== null &&
              !Array.isArray(stateData)
            ) {
              const stateRecord = stateData as Record<string, unknown>;
              const modelData = stateRecord.model;
              if (
                typeof modelData === "object" &&
                modelData !== null &&
                !Array.isArray(modelData)
              ) {
                const modelRecord = modelData as Record<string, unknown>;
                if (
                  typeof modelRecord.provider === "string" &&
                  typeof modelRecord.id === "string" &&
                  typeof stateRecord.thinkingLevel === "string"
                ) {
                  parsedModel = {
                    provider: modelRecord.provider,
                    id: modelRecord.id,
                    thinkingLevel: stateRecord.thinkingLevel,
                  };
                }
              }
              if (typeof stateRecord.sessionFile === "string") {
                parsedSessionFile = stateRecord.sessionFile;
              }
            }
            if (parsedModel === null) {
              getStateCheck = {
                ok: false,
                detail: "get_state response had no model or thinkingLevel",
              };
            } else {
              model = parsedModel;
              sessionFile = parsedSessionFile;
              getStateCheck = {
                ok: true,
                detail: `model ${parsedModel.provider}/${parsedModel.id}`,
              };
            }
          }
        }
      }
    }
    if (model === null && omp.model !== undefined) {
      model = {
        provider: omp.model.provider,
        id: omp.model.id,
        thinkingLevel: omp.model.thinkingLevel,
      };
    }
    const skillCopies = omp.skills ?? [];
    let skillsDiscovery: SkillDiscovery[] | null = null;
    let skillsDetail: string | null = null;
    if (skillCopies.length > 0) {
      const undiscovered = (): SkillDiscovery[] =>
        skillCopies.map((skill) => ({
          name: skill.name,
          path: skill.path,
          copiedTo: skill.copiedTo,
          discovered: null,
        }));
      const failSkills = (reason: string, timedOut = false): void => {
        const list = undiscovered();
        skillsDiscovery = list;
        skillsDetail = timedOut
          ? reason
          : `${reason}: ${describeUndiscovered(list)}`;
      };
      if (!hostAlive) {
        failSkills("run host is not alive");
      } else if (omp.socket === null) {
        failSkills("Run host has no socket recorded");
      } else {
        const response = await hostRequest(omp.socket, {
          op: "rpc",
          command: { type: "get_available_commands" },
          timeoutMs: 10000,
        });
        if (!response.ok) {
          const timedOut =
            isResponseTimeout(response.context) ||
            response.message.startsWith("Timed out waiting for response to");
          failSkills(
            timedOut
              ? "get_available_commands timed out"
              : `get_available_commands failed: ${response.message}`,
            timedOut,
          );
        } else {
          let frame: Record<string, unknown> | null = null;
          if (
            typeof response.data === "object" &&
            response.data !== null &&
            !Array.isArray(response.data)
          ) {
            frame = response.data as Record<string, unknown>;
          }
          if (frame === null) {
            failSkills("get_available_commands failed: invalid response");
          } else if (frame.success !== true) {
            const ompError =
              typeof frame.error === "string" && frame.error.length > 0
                ? frame.error
                : "get_available_commands failed";
            failSkills(`get_available_commands failed: ${ompError}`);
          } else {
            const frameData = frame.data;
            let commands: unknown[] | null = null;
            if (
              typeof frameData === "object" &&
              frameData !== null &&
              !Array.isArray(frameData)
            ) {
              const candidate = (frameData as Record<string, unknown>).commands;
              if (Array.isArray(candidate)) {
                commands = candidate;
              }
            }
            if (commands === null) {
              failSkills(
                "get_available_commands response had no commands array",
              );
            } else {
              skillsDetail = null;
              skillsDiscovery = skillCopies.map((skill) => {
                const expectedName = `skill:${skill.name}`;
                const discovered = commands.some((entry) => {
                  if (
                    typeof entry !== "object" ||
                    entry === null ||
                    Array.isArray(entry)
                  ) {
                    return false;
                  }
                  return (entry as Record<string, unknown>).name === expectedName;
                });
                return {
                  name: skill.name,
                  path: skill.path,
                  copiedTo: skill.copiedTo,
                  discovered,
                };
              });
            }
          }
        }
      }
    }
    const checks = runChecks(
      state,
      {
        hostAlive,
        ompAlive,
        sessionFile,
        getState: getStateCheck,
        skills:
          skillsDiscovery === null
            ? null
            : { list: skillsDiscovery, detail: skillsDetail },
      },
      profilesDir,
    );
    const data = {
      runId: state.runId,
      ompVersion: omp.version,
      extensions: omp.extensions,
      model,
      ...(skillsDiscovery === null ? {} : { skills: skillsDiscovery }),
      isolation: {
        profile: state.profile,
        profileName: omp.profileName,
        scratchDir: state.scratchDir,
        evidenceDir: state.evidenceDir,
        socket: omp.socket,
        tmuxSocket: state.tmux?.socket ?? null,
      },
      host: { alive: hostAlive },
      omp: { alive: ompAlive },
      checks,
    };
    const failed = checks.filter((check) => check.required && !check.ok);
    if (failed.length > 0) {
      const names = failed.map((check) => check.name).join(", ");
      throw new VerifyError(
        "check_failed",
        `doctor: failed checks: ${names}`,
        failed[0]?.fix ?? "omp-verify doctor",
        data,
      );
    }
    return data;
  },
});
