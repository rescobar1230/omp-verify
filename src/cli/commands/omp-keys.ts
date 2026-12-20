import { VerifyError } from "../../core/errors.ts";
import { assertOwnedTmuxSocket, runRoot } from "../../core/run-store.ts";
import { loadOmpRun, recordEvent } from "../../drivers/omp/record.ts";
import { sendKeys } from "../../drivers/tmux/tmux.ts";
import { register } from "../registry.ts";

register({
  path: ["omp", "keys"],
  summary:
    "Send keys to a tmux-lane omp terminal; follow with omp screen to wait for the screen to settle (two equal captures --settle-ms apart, default 500 ms) under its --timeout deadline (default 30 s) and assert visible text such as a status line (--expect-text \"status: ready\").",
  acceptsPositionals: true,
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to send keys to",
      required: true,
    },
    {
      name: "--literal",
      type: "boolean",
      default: false,
      description:
        "Send each key literally as a string (tmux send-keys -l) instead of as a tmux key name",
    },
  ],
  examples: [
    'omp-verify omp keys --run ov-20260101T000000-abcdef -- "hello" Enter',
    'omp-verify omp keys --run ov-20260101T000000-abcdef --literal -- "C-c"',
    'omp-verify omp keys --run ov-20260101T000000-abcdef -- "C-d"',
  ],
  async run(args, ctx) {
    const runId =
      typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp keys requires --run <id>",
        "omp-verify omp keys --help",
      );
    }
    const keys = args.positionals;
    if (keys.length === 0) {
      throw new VerifyError(
        "usage",
        "omp keys requires at least one key after --",
        `omp-verify omp keys --run ${runId} -- <key>...`,
      );
    }
    const literal = args.options["--literal"] === true;
    const root = runRoot(ctx.env);
    const state = loadOmpRun(root, runId, ["tmux"]);
    const tmux = state.tmux;
    if (tmux === null) {
      throw new VerifyError(
        "precondition",
        `Run ${runId} has no tmux window recorded`,
        `omp-verify evidence --run ${runId}`,
      );
    }
    assertOwnedTmuxSocket(state.runId, tmux.socket);
    sendKeys(tmux, keys, literal);
    await recordEvent(root, state, { type: "keys", keys, literal });
    return { runId, sent: keys };
  },
});
