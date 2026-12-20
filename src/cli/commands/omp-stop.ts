import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { VerifyError } from "../../core/errors.ts";
import { summarizeOmpRun } from "../../core/omp-summary.ts";
import { assertOwnedTmuxSocket, runRoot } from "../../core/run-store.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { appendAndRebuild, loadOmpRun, readEvents } from "../../drivers/omp/record.ts";
import { procIdentity } from "../../drivers/process/proc-identity.ts";
import { killServer, sendKeys } from "../../drivers/tmux/tmux.ts";
import { register } from "../registry.ts";

register({
  path: ["omp", "stop"],
  summary:
    "Stop an omp run: on the rpc lane close omp's stdin and wait for it to exit; on the tmux lane send C-c twice and C-d, wait for the pane process to exit, then kill the run's own tmux server.",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to stop",
      required: true,
    },
    {
      name: "--timeout",
      type: "number",
      default: 10,
      description:
        "Seconds to wait: for omp to exit after closing stdin on the rpc lane, or for the pane process to exit after sending keys on the tmux lane",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description:
        "Show recorded pids and whether they are alive; on a tmux run also show the keys stop would send and the tmux socket and window it would kill; contacts no host, sends no keys, and kills or signals nothing",
    },
  ],
  examples: [
    "omp-verify omp stop --run ov-20260101T000000-abcdef",
    "omp-verify omp stop --run ov-20260101T000000-abcdef --timeout 5",
    "omp-verify omp stop --run ov-20260101T000000-abcdef --dry-run",
  ],
  async run(args, ctx) {
    const runId = typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp stop requires --run <id>",
        "omp-verify omp stop --help",
      );
    }
    const timeoutSec =
      typeof args.options["--timeout"] === "number" ? args.options["--timeout"] : 10;
    const root = runRoot(ctx.env);
    const state = loadOmpRun(root, runId, ["rpc", "tmux"]);
    if (state.tmux !== null) {
      assertOwnedTmuxSocket(state.runId, state.tmux.socket);
    }
    if (args.options["--dry-run"] === true) {
      const data: Record<string, unknown> = {
        runId: state.runId,
        done: false,
        wouldStop: state.pids.map((entry) => ({
          pid: entry.pid,
          pgid: entry.pgid,
          role: entry.role,
          alive: procIdentity(entry.pid).alive,
        })),
      };
      if (state.omp?.lane === "tmux") {
        if (state.tmux === null) {
          throw new VerifyError(
            "precondition",
            `Run ${runId} has no tmux window recorded`,
            `omp-verify evidence --run ${runId}`,
          );
        }
        data.wouldSendKeys = ["C-c", "C-c", "C-d"];
        data.wouldKillTmux = {
          socket: state.tmux.socket,
          window: state.tmux.window,
        };
      }
      return data;
    }
    const events = readEvents(state.evidenceDir);
    const exitEvent = [...events].reverse().find((event) => event.type === "omp_exit");
    if (exitEvent !== undefined) {
      const summaryPath = join(state.evidenceDir, "summary.json");
      let summary: unknown = null;
      if (existsSync(summaryPath)) {
        try {
          summary = JSON.parse(readFileSync(summaryPath, "utf8"));
        } catch {
          summary = null;
        }
      }
      if (typeof summary !== "object" || summary === null || Array.isArray(summary)) {
        summary = summarizeOmpRun(state, events, ctx.version);
      }
      return { runId: state.runId, alreadyStopped: true, summary };
    }
    if (state.omp?.lane === "tmux") {
      const tmux = state.tmux;
      if (tmux === null) {
        throw new VerifyError(
          "precondition",
          `Run ${runId} has no tmux window recorded`,
          `omp-verify evidence --run ${runId}`,
        );
      }
      const deadline = Date.now() + timeoutSec * 1000;
      for (const key of ["C-c", "C-c", "C-d"]) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        try {
          sendKeys(tmux, [key], false, { timeoutMs: remaining });
        } catch {
          // The server or pane is already gone, or the key call hit the deadline.
        }
      }
      const pane = state.pids.find((entry) => entry.role === "omp");
      const paneGone = (): boolean => {
        if (pane === undefined) {
          return false;
        }
        const identity = procIdentity(pane.pid);
        if (!identity.alive) {
          return true;
        }
        return pane.startTime !== undefined && identity.startTime !== pane.startTime;
      };
      while (!paneGone() && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await delay(Math.min(100, remaining));
      }
      const paneExited = paneGone();
      killServer(tmux.socket);
      appendAndRebuild(state, {
        type: "omp_exit",
        code: null,
        signal: null,
        lane: "tmux",
        paneExited,
      });
      const summary = summarizeOmpRun(state, readEvents(state.evidenceDir), ctx.version);
      return { runId: state.runId, lane: "tmux", ompExit: null, summary };
    }
    const socket = state.omp?.socket ?? null;
    if (socket === null) {
      throw new VerifyError(
        "precondition",
        `Run ${runId} has no omp host socket recorded`,
        `omp-verify evidence --run ${runId}`,
      );
    }
    const response = await hostRequest(socket, { op: "stop", timeoutMs: timeoutSec * 1000 });
    if (response.ok) {
      return response.data;
    }
    throw new VerifyError(response.code, response.message, response.fix, response.context);
  },
});
