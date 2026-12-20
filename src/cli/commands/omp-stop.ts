import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { summarizeOmpRun } from "../../core/omp-summary.ts";
import { runRoot } from "../../core/run-store.ts";
import { hostRequest } from "../../drivers/omp/host-client.ts";
import { loadOmpRun, readEvents } from "../../drivers/omp/record.ts";
import { procIdentity } from "../../drivers/process/proc-identity.ts";
import { register } from "../registry.ts";

register({
  path: ["omp", "stop"],
  summary: "Stop an omp run by closing omp's stdin and wait for it to exit.",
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
      description: "Seconds to wait for omp to exit after closing stdin before signalling its process group",
    },
    {
      name: "--dry-run",
      type: "boolean",
      default: false,
      description: "Show recorded pids and whether they are alive; contacts no host and signals nothing",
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
    const state = loadOmpRun(root, runId, ["rpc"]);
    if (args.options["--dry-run"] === true) {
      return {
        runId: state.runId,
        done: false,
        wouldStop: state.pids.map((entry) => ({
          pid: entry.pid,
          pgid: entry.pgid,
          role: entry.role,
          alive: procIdentity(entry.pid).alive,
        })),
      };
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
