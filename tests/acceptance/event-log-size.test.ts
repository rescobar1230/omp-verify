import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { OmpEvent } from "../../src/core/omp-summary.ts";
import { collectSubagents } from "../../src/core/subagent-lifecycle.ts";
import { collectToolCalls } from "../../src/core/tool-calls.ts";
import { ompEnv, parseJsonObject, spawnCli, type OmpTestEnv } from "../helpers.ts";

const GENERATOR = fileURLToPath(new URL("../generate-event-log.ts", import.meta.url));

interface Generated {
  runId: string;
  eventsPath: string;
  bytes: number;
  calls: number;
  subagents: number;
  snapshots: number;
  exitCode: number;
}

function generate(testEnv: OmpTestEnv, bytes: number): Generated {
  const stdout = execFileSync(
    process.execPath,
    ["--import", "tsx", GENERATOR, "--bytes", String(bytes)],
    { env: { ...process.env, ...testEnv.env }, encoding: "utf8" },
  );
  return JSON.parse(stdout) as Generated;
}

async function data(testEnv: OmpTestEnv, args: string[]): Promise<Record<string, unknown>> {
  const result = await spawnCli(args, { cwd: testEnv.home, env: testEnv.env });
  assert.equal(result.code, 0, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
  return parseJsonObject(result.stdout).data as Record<string, unknown>;
}

test("Story 1: tools, subagents, state --history and prompt report what a generated earlier log holds", async () => {
  const testEnv = ompEnv();
  const log = generate(testEnv, 2_000_000);
  assert.ok(log.bytes >= 2_000_000 && log.bytes === statSync(log.eventsPath).size);
  assert.ok(log.calls > 0 && log.subagents > 0 && log.snapshots > 0);
  const run = ["--run", log.runId];

  const tools = await data(testEnv, ["omp", "tools", ...run, "--all"]);
  assert.equal((tools.calls as unknown[]).length, log.calls);
  const subagents = await data(testEnv, ["omp", "subagents", ...run]);
  assert.equal((subagents.subagents as unknown[]).length, log.subagents);
  const state = await data(testEnv, ["omp", "state", ...run, "--history"]);
  assert.equal((state.snapshots as unknown[]).length, log.snapshots);

  const prompt = await spawnCli(["omp", "prompt", ...run, "--", "x"], {
    cwd: testEnv.home,
    env: testEnv.env,
  });
  const error = parseJsonObject(prompt.stdout).error as Record<string, unknown>;
  assert.equal(prompt.code, 2, prompt.stdout);
  assert.equal(error.message, `omp exited with code ${log.exitCode}`);
});

test("Story 10: a 40 MB earlier log gives the same tool calls and subagents as before it is reduced", async () => {
  const testEnv = ompEnv();
  const log = generate(testEnv, 40_000_000);
  // Parsed here without the product reader, so these keep every repeated message.
  const unreduced = readFileSync(log.eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as OmpEvent);

  const tools = await data(testEnv, ["omp", "tools", "--run", log.runId, "--all"]);
  assert.deepEqual(tools.calls, collectToolCalls(unreduced));
  const subagents = await data(testEnv, ["omp", "subagents", "--run", log.runId]);
  assert.deepEqual(subagents.subagents, collectSubagents(unreduced).subagents);
});
