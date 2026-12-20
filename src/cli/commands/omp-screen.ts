import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VerifyError } from "../../core/errors.ts";
import { assertOwnedTmuxSocket, runRoot } from "../../core/run-store.ts";
import { loadOmpRun, recordAssertion, recordEvent } from "../../drivers/omp/record.ts";
import { waitForStableScreen } from "../../drivers/tmux/screen-settle.ts";
import { capturePane } from "../../drivers/tmux/tmux.ts";
import { register } from "../registry.ts";

register({
  path: ["omp", "screen"],
  summary:
    "Capture a tmux-lane omp screen once it stops changing (two equal consecutive captures --settle-ms apart, default 500 ms) under a --timeout deadline (default 30 s), save the pane text to evidence/panes/<NNN>-<label|screen>.txt, and optionally assert visible text such as a status line (for example --expect-text \"status: ready\").",
  options: [
    {
      name: "--run",
      type: "string",
      default: null,
      description: "Run id to capture the screen for",
      required: true,
    },
    {
      name: "--settle-ms",
      type: "number",
      default: 500,
      description:
        "Milliseconds between two capture-pane snapshots that must be identical for the screen to count as settled",
    },
    {
      name: "--timeout",
      type: "number",
      default: 30,
      description:
        "Seconds allowed from the first capture until the screen settles; on expiry the last capture is saved and the command exits 1 check_failed",
    },
    {
      name: "--label",
      type: "string",
      default: null,
      description:
        "File name label under evidence/panes (default screen); must match [A-Za-z0-9._-]+",
    },
    {
      name: "--expect-text",
      type: "string[]",
      default: [],
      description:
        "Assert the settled screen contains this text (repeatable); recorded as screen: expect-text <s>",
    },
    {
      name: "--expect-regex",
      type: "string[]",
      default: [],
      description:
        "Assert the settled screen matches this JavaScript regex (repeatable); regexes are compiled before the first capture; recorded as screen: expect-regex <re>",
    },
    {
      name: "--wait-for-text",
      type: "string",
      default: null,
      description:
        "Keep capturing until the screen contains this text and two consecutive captures are equal, under the same --timeout deadline",
    },
  ],
  examples: [
    'omp-verify omp screen --run ov-20260101T000000-abcdef --expect-text "status: ready"',
    'omp-verify omp screen --run ov-20260101T000000-abcdef --wait-for-text "status: ready" --settle-ms 500 --timeout 30',
    'omp-verify omp screen --run ov-20260101T000000-abcdef --label status --expect-regex "status: (idle|running)"',
  ],
  async run(args, ctx) {
    const runId =
      typeof args.options["--run"] === "string" ? args.options["--run"] : null;
    if (runId === null) {
      throw new VerifyError(
        "usage",
        "omp screen requires --run <id>",
        "omp-verify omp screen --help",
      );
    }
    const settleMs =
      typeof args.options["--settle-ms"] === "number" ? args.options["--settle-ms"] : 500;
    if (!Number.isFinite(settleMs) || settleMs <= 0) {
      throw new VerifyError(
        "usage",
        `--settle-ms must be a positive number, got: ${settleMs}`,
        "omp-verify omp screen --help",
      );
    }
    const timeoutSec =
      typeof args.options["--timeout"] === "number" ? args.options["--timeout"] : 30;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new VerifyError(
        "usage",
        `--timeout must be a positive number, got: ${timeoutSec}`,
        "omp-verify omp screen --help",
      );
    }
    const rawLabel = args.options["--label"];
    const label = typeof rawLabel === "string" ? rawLabel : "screen";
    if (!/^[A-Za-z0-9._-]+$/.test(label)) {
      throw new VerifyError(
        "usage",
        `Invalid --label: ${label}; allowed characters are letters, digits, dot, underscore and hyphen`,
        "omp-verify omp screen --help",
      );
    }
    const rawExpectText = args.options["--expect-text"];
    const expectTexts = Array.isArray(rawExpectText)
      ? rawExpectText.filter((value): value is string => typeof value === "string")
      : [];
    const rawExpectRegex = args.options["--expect-regex"];
    const expectRegexSources = Array.isArray(rawExpectRegex)
      ? rawExpectRegex.filter((value): value is string => typeof value === "string")
      : [];
    const compiled: { source: string; regex: RegExp }[] = [];
    for (const source of expectRegexSources) {
      try {
        compiled.push({ source, regex: new RegExp(source) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new VerifyError(
          "usage",
          `Invalid --expect-regex ${source}: ${reason}`,
          "omp-verify omp screen --help",
        );
      }
    }
    const rawWaitForText = args.options["--wait-for-text"];
    const waitForText = typeof rawWaitForText === "string" ? rawWaitForText : null;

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
    const result = await waitForStableScreen(
      () => capturePane(tmux),
      {
        settleMs,
        timeoutMs: timeoutSec * 1000,
        ...(waitForText === null
          ? {}
          : { until: (text: string) => text.includes(waitForText) }),
      },
    );

    const panesDir = join(state.evidenceDir, "panes");
    mkdirSync(panesDir, { recursive: true });
    const panes = existsSync(panesDir)
      ? readdirSync(panesDir).filter((name) => name.endsWith(".txt"))
      : [];
    const fileNumber = String(panes.length + 1).padStart(3, "0");
    const fileName = `${fileNumber}-${label}.txt`;
    writeFileSync(join(panesDir, fileName), result.text, "utf8");
    const relativeFile = `panes/${fileName}`;
    const lines =
      result.text.length === 0
        ? 0
        : result.text.replace(/\n$/, "").split("\n").length;
    await recordEvent(root, state, {
      type: "pane",
      file: relativeFile,
      settled: result.settled,
    });

    const assertions: { name: string; passed: boolean }[] = [];
    if (result.settled) {
      for (const expectation of expectTexts) {
        const name = `screen: expect-text ${expectation}`;
        const passed = result.text.includes(expectation);
        assertions.push({ name, passed });
        await recordAssertion(root, state, { name, passed });
      }
      for (const expectation of compiled) {
        const name = `screen: expect-regex ${expectation.source}`;
        const passed = expectation.regex.test(result.text);
        assertions.push({ name, passed });
        await recordAssertion(root, state, { name, passed });
      }
    } else {
      const name =
        waitForText === null
          ? `screen: settled within ${timeoutSec} s`
          : `screen: wait-for-text ${waitForText}`;
      assertions.push({ name, passed: false });
      await recordAssertion(root, state, { name, passed: false });
    }
    const data = {
      runId: state.runId,
      settled: result.settled,
      file: relativeFile,
      text: result.text,
      lines,
      assertions,
    };
    if (!result.settled) {
      const detail =
        waitForText === null
          ? `Screen did not settle within ${timeoutSec} s`
          : `Text "${waitForText}" did not appear on a settled screen within ${timeoutSec} s`;
      throw new VerifyError(
        "check_failed",
        `${detail} (saved ${relativeFile})`,
        `omp-verify evidence --run ${runId}`,
        data,
      );
    }
    const failed = assertions.find((assertion) => !assertion.passed);
    if (failed !== undefined) {
      throw new VerifyError(
        "check_failed",
        `Screen expectation failed: ${failed.name} (saved ${relativeFile})`,
        `omp-verify evidence --run ${runId}`,
        data,
      );
    }
    return data;
  },
});
