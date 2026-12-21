import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { procIdentity } from "../../src/drivers/process/proc-identity.ts";
import {
  FAKE_OMP_BIN,
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
  writeConfig,
} from "../helpers.ts";

const TUI_SCENARIO_PATH = fileURLToPath(
  new URL("../fakes/scenarios/tui.json", import.meta.url),
);

function killTmuxServer(socket: string): void {
  spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
}

function readState(runDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<string, unknown>;
}

function procPgrp(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const commEnd = stat.lastIndexOf(")");
  const fields = stat.slice(commEnd + 2).split(" ");
  return Number(fields[2]);
}

function launchSocket(data: Record<string, unknown>): string {
  const tmux = data.tmux;
  if (
    typeof tmux === "object" &&
    tmux !== null &&
    "socket" in tmux &&
    typeof tmux.socket === "string"
  ) {
    return tmux.socket;
  }
  assert.fail(`launch data has no tmux socket: ${JSON.stringify(data)}`);
}

function readRecords(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? [parsed as Record<string, unknown>]
          : [];
      } catch {
        return [];
      }
    });
}

async function waitForRecord(
  path: string,
  predicate: (record: Record<string, unknown>) => boolean,
  label: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5000;
  while (true) {
    const found = readRecords(path).find(predicate);
    if (found !== undefined) {
      return found;
    }
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}; records: ${JSON.stringify(readRecords(path))}`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

test("Story 8: omp launch --lane tmux starts omp in a dedicated detached tmux window", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  const data = launch.body.data as Record<string, unknown> | undefined;
  const runId = typeof data?.runId === "string" ? data.runId : null;
  t.after(() => {
    if (runId !== null) {
      killTmuxServer(`omp-verify-${runId}`);
    }
    killRecorded(testEnv.home);
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.command, "omp launch");
  const launchData = launch.body.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(launchData).sort(), [
    "evidenceDir",
    "lane",
    "ompArgs",
    "pids",
    "profile",
    "runId",
    "scratchDir",
    "skills",
    "tmux",
  ]);
  const id = launchData.runId as string;
  const runDir = join(testEnv.home, "runs", id);
  const scratchDir = join(runDir, "scratch");
  assert.equal(launchData.lane, "tmux");
  assert.deepEqual(launchData.tmux, {
    socket: `omp-verify-${id}`,
    window: id,
  });
  assert.equal(launchData.profile, join(testEnv.profilesDir, `omp-verify-${id}`));
  assert.equal(launchData.scratchDir, scratchDir);
  assert.equal(launchData.evidenceDir, join(runDir, "evidence"));
  assert.deepEqual(launchData.ompArgs, [
    "--profile",
    `omp-verify-${id}`,
    "--no-extensions",
    "--no-rules",
    "--no-context-files",
    "--config",
    join(runDir, "omp-isolation.yml"),
    "--cwd",
    scratchDir,
    "--max-cost",
    "0.5",
    "--max-time",
    "600",
    "--model",
    "haiku",
    "--thinking",
    "high",
  ]);
  const pids = launchData.pids as Array<Record<string, unknown>>;
  assert.equal(pids.length, 1);
  assert.deepEqual(Object.keys(pids[0] ?? {}).sort(), ["pgid", "pid", "role"]);
  assert.equal(pids[0]?.role, "omp");
  const panePid = pids[0]?.pid as number;
  assert.equal(pids[0]?.pgid, procPgrp(panePid));

  const start = await waitForRecord(
    launch.recordPath,
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--profile"),
    "fake omp start record",
  );
  assert.deepEqual(start.argv, launchData.ompArgs);
  assert.equal((start.argv as string[]).includes("--mode"), false);
  assert.equal((start.argv as string[]).includes("--no-ui"), false);
  const startEnv = start.env as Record<string, string> | undefined;
  assert.equal(startEnv?.OMP_PROFILE, `omp-verify-${id}`);
  assert.equal("PI_PROFILE" in (startEnv ?? {}), false);
  assert.equal("PI_CODING_AGENT_DIR" in (startEnv ?? {}), false);

  const state = readState(runDir);
  assert.equal(state.kind, "omp");
  assert.deepEqual(state.tmux, { socket: `omp-verify-${id}`, window: id });
  const omp = state.omp as Record<string, unknown>;
  assert.equal(omp.lane, "tmux");
  assert.equal(omp.socket, null);
  assert.equal("model" in omp, false);
  assert.equal(omp.profileName, `omp-verify-${id}`);
  const statePids = state.pids as Array<Record<string, unknown>>;
  assert.equal(statePids.length, 1);
  assert.equal(statePids[0]?.role, "omp");
  assert.equal(statePids[0]?.pid, panePid);
  assert.equal(statePids[0]?.pgid, procPgrp(panePid));
  assert.equal(typeof statePids[0]?.startTime, "string");
  assert.ok((statePids[0]?.startTime as string).length > 0);
});

test("Story 1: omp launch --lane tmux writes omp-isolation.yml in the run dir and passes it via --config", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  const data = launch.body.data as Record<string, unknown> | undefined;
  const runId = typeof data?.runId === "string" ? data.runId : null;
  t.after(() => {
    if (runId !== null) {
      killTmuxServer(`omp-verify-${runId}`);
    }
    killRecorded(testEnv.home);
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runDir = join(testEnv.home, "runs", launchData.runId as string);
  const scratchDir = join(runDir, "scratch");
  const overlayPath = join(runDir, "omp-isolation.yml");
  assert.equal(
    readFileSync(overlayPath, "utf8"),
    "skills:\n  enableAgentsUser: false\n  enablePiUser: false\n",
  );
  const state = readState(runDir);
  assert.deepEqual((state.omp as Record<string, unknown>).args, launchData.ompArgs);
  const ompArgs = launchData.ompArgs as string[];
  const cwdIndex = ompArgs.indexOf("--cwd");
  assert.deepEqual(ompArgs.slice(cwdIndex - 4, cwdIndex + 2), [
    "--no-rules",
    "--no-context-files",
    "--config",
    overlayPath,
    "--cwd",
    scratchDir,
  ]);
});

test("Story 8: tmux lane takes model and thinking from options, else launch config, else haiku/high", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  writeConfig(cwd, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { model: "cfg/model", thinking: "low" },
  });
  const sockets: string[] = [];
  t.after(() => {
    for (const socket of sockets) {
      killTmuxServer(socket);
    }
    killRecorded(testEnv.home);
  });

  const fromConfig = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(fromConfig.result.code, 0, fromConfig.result.stdout + fromConfig.result.stderr);
  const configData = fromConfig.body.data as Record<string, unknown>;
  sockets.push(launchSocket(configData));
  const configArgs = configData.ompArgs as string[];
  assert.equal(configArgs[configArgs.indexOf("--model") + 1], "cfg/model");
  assert.equal(configArgs[configArgs.indexOf("--thinking") + 1], "low");

  const fromOption = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: [
      "--lane",
      "tmux",
      "--cols",
      "80",
      "--rows",
      "24",
      "--model",
      "x",
      "--thinking",
      "medium",
    ],
  });
  assert.equal(fromOption.result.code, 0, fromOption.result.stdout + fromOption.result.stderr);
  const optionData = fromOption.body.data as Record<string, unknown>;
  sockets.push(launchSocket(optionData));
  const optionArgs = optionData.ompArgs as string[];
  assert.equal(optionArgs[optionArgs.indexOf("--model") + 1], "x");
  assert.equal(optionArgs[optionArgs.indexOf("--thinking") + 1], "medium");
});

test("Story 8: omp keys sends keys to the tmux window, records the event, and supports --literal", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const sent = await spawnCli(["omp", "keys", "--run", runId, "--", "hello", "Enter"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(sent.code, 0, sent.stdout + sent.stderr);
  const sentBody = parseJsonObject(sent.stdout);
  assert.equal(sentBody.ok, true);
  assert.equal(sentBody.command, "omp keys");
  assert.deepEqual(sentBody.data, { runId, sent: ["hello", "Enter"] });
  await waitForRecord(
    launch.recordPath,
    (record) => record.event === "stdin" && record.line === "hello",
    "fake omp stdin line",
  );
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const events = readRecords(eventsPath);
  const keysEvent = events.find((event) => event.type === "keys");
  assert.ok(keysEvent, `missing keys event in ${JSON.stringify(events)}`);
  assert.deepEqual(keysEvent.keys, ["hello", "Enter"]);
  assert.equal(keysEvent.literal, false);

  const literal = await spawnCli(
    ["omp", "keys", "--run", runId, "--literal", "--", "C-c"],
    { cwd, env: testEnv.env },
  );
  assert.equal(literal.code, 0, literal.stdout + literal.stderr);
  assert.deepEqual((parseJsonObject(literal.stdout).data as Record<string, unknown>).sent, ["C-c"]);
  const literalEvent = readRecords(eventsPath).find(
    (event) => event.type === "keys" && event.literal === true,
  );
  assert.ok(literalEvent, "missing literal keys event");
  assert.deepEqual(literalEvent.keys, ["C-c"]);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  assert.equal(procIdentity(panePid).alive, true, "literal C-c must not interrupt omp");

  const none = await spawnCli(["omp", "keys", "--run", runId], { cwd, env: testEnv.env });
  assert.equal(none.code, 2, none.stdout + none.stderr);
  const noneError = parseJsonObject(none.stdout).error as Record<string, unknown>;
  assert.equal(noneError.code, "usage");
});

test("Story 8: omp keys reports a tmux error as precondition naming tmux stderr and the screen fix", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });
  killTmuxServer(launchSocket(data));

  const result = await spawnCli(["omp", "keys", "--run", runId, "--", "Enter"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("no server running"), error.message as string);
  assert.equal(error.fix, `omp-verify omp screen --run ${runId}`);
});

test("Story 8: omp screen settles, saves numbered pane files with labels, and checks expect-text with expect-regex", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const panesDir = join(runDir, "evidence", "panes");
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const first = await spawnCli(
    ["omp", "screen", "--run", runId, "--settle-ms", "200", "--timeout", "5"],
    { cwd, env: testEnv.env },
  );
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const firstBody = parseJsonObject(first.stdout);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.command, "omp screen");
  const firstData = firstBody.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(firstData).sort(), [
    "assertions",
    "file",
    "lines",
    "runId",
    "settled",
    "text",
  ]);
  assert.equal(firstData.runId, runId);
  assert.equal(firstData.settled, true);
  assert.equal(firstData.file, "panes/001-screen.txt");
  assert.ok((firstData.text as string).includes("fake omp ready"), firstData.text as string);
  assert.ok((firstData.text as string).includes("status: idle"), firstData.text as string);
  assert.equal(typeof firstData.lines, "number");
  assert.ok((firstData.lines as number) >= 2);
  assert.deepEqual(firstData.assertions, []);
  assert.equal(
    readFileSync(join(panesDir, "001-screen.txt"), "utf8"),
    firstData.text as string,
  );
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const paneEvent = readRecords(eventsPath).find((event) => event.type === "pane");
  assert.ok(paneEvent, "missing pane event");
  assert.equal(paneEvent.file, "panes/001-screen.txt");
  assert.equal(paneEvent.settled, true);

  const second = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--label",
      "status",
      "--expect-text",
      "status: idle",
      "--expect-regex",
      "status: i[a-z]+",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(second.code, 0, second.stdout + second.stderr);
  const secondData = parseJsonObject(second.stdout).data as Record<string, unknown>;
  assert.equal(secondData.file, "panes/002-status.txt");
  assert.deepEqual(secondData.assertions, [
    { name: "screen: expect-text status: idle", passed: true },
    { name: "screen: expect-regex status: i[a-z]+", passed: true },
  ]);
  assert.ok(existsSync(join(panesDir, "002-status.txt")));
  const assertionEvents = readRecords(eventsPath).filter(
    (event) => event.type === "assertion",
  );
  assert.deepEqual(
    assertionEvents.map((event) => ({ name: event.name, passed: event.passed })),
    [
      { name: "screen: expect-text status: idle", passed: true },
      { name: "screen: expect-regex status: i[a-z]+", passed: true },
    ],
  );

  const third = await spawnCli(
    ["omp", "screen", "--run", runId, "--settle-ms", "200", "--timeout", "5"],
    { cwd, env: testEnv.env },
  );
  assert.equal(third.code, 0, third.stdout + third.stderr);
  assert.equal(
    (parseJsonObject(third.stdout).data as Record<string, unknown>).file,
    "panes/003-screen.txt",
  );

  const evidence = await spawnCli(["evidence", "--run", runId], { cwd, env: testEnv.env });
  assert.equal(evidence.code, 0, evidence.stdout + evidence.stderr);
  const files = (parseJsonObject(evidence.stdout).data as Record<string, unknown>)
    .files as string[];
  for (const paneFile of [
    "panes/001-screen.txt",
    "panes/002-status.txt",
    "panes/003-screen.txt",
  ]) {
    assert.ok(files.includes(paneFile), `evidence files missing ${paneFile}: ${files.join(", ")}`);
  }
});

test("Story 8: omp screen exits 1 check_failed naming a failed expectation and rejects bad input as usage", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const panesDir = join(runDir, "evidence", "panes");
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const failedText = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--expect-text",
      "missing text",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(failedText.code, 1, failedText.stdout + failedText.stderr);
  const failedBody = parseJsonObject(failedText.stdout);
  assert.equal(failedBody.ok, false);
  const failedError = failedBody.error as Record<string, unknown>;
  assert.equal(failedError.code, "check_failed");
  assert.ok(
    (failedError.message as string).includes("screen: expect-text missing text"),
    failedError.message as string,
  );
  assert.ok(
    (failedError.message as string).includes("panes/001-screen.txt"),
    failedError.message as string,
  );
  const failedData = failedError.context as Record<string, unknown>;
  assert.equal(failedData.settled, true);
  assert.equal(failedData.file, "panes/001-screen.txt");
  assert.deepEqual(failedData.assertions, [
    { name: "screen: expect-text missing text", passed: false },
  ]);
  assert.ok(existsSync(join(panesDir, "001-screen.txt")));

  const failedRegex = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--expect-regex",
      "status: running",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(failedRegex.code, 1, failedRegex.stdout + failedRegex.stderr);
  const regexError = parseJsonObject(failedRegex.stdout).error as Record<string, unknown>;
  assert.equal(regexError.code, "check_failed");
  assert.ok(
    (regexError.message as string).includes("screen: expect-regex status: running"),
    regexError.message as string,
  );
  assert.ok(
    (regexError.message as string).includes("panes/002-screen.txt"),
    regexError.message as string,
  );

  const invalidRegex = await spawnCli(
    ["omp", "screen", "--run", runId, "--expect-regex", "["],
    { cwd, env: testEnv.env },
  );
  assert.equal(invalidRegex.code, 2, invalidRegex.stdout + invalidRegex.stderr);
  const regexUsage = parseJsonObject(invalidRegex.stdout).error as Record<string, unknown>;
  assert.equal(regexUsage.code, "usage");
  assert.ok((regexUsage.message as string).includes("["), regexUsage.message as string);
  assert.equal(existsSync(join(panesDir, "003-screen.txt")), false);

  const badLabel = await spawnCli(
    ["omp", "screen", "--run", runId, "--label", "bad/label"],
    { cwd, env: testEnv.env },
  );
  assert.equal(badLabel.code, 2, badLabel.stdout + badLabel.stderr);
  assert.equal(
    (parseJsonObject(badLabel.stdout).error as Record<string, unknown>).code,
    "usage",
  );
  const zeroSettle = await spawnCli(
    ["omp", "screen", "--run", runId, "--settle-ms", "0"],
    { cwd, env: testEnv.env },
  );
  assert.equal(zeroSettle.code, 2, zeroSettle.stdout + zeroSettle.stderr);
  assert.equal(
    (parseJsonObject(zeroSettle.stdout).error as Record<string, unknown>).code,
    "usage",
  );
  const zeroTimeout = await spawnCli(
    ["omp", "screen", "--run", runId, "--timeout", "0"],
    { cwd, env: testEnv.env },
  );
  assert.equal(zeroTimeout.code, 2, zeroTimeout.stdout + zeroTimeout.stderr);
  assert.equal(
    (parseJsonObject(zeroTimeout.stdout).error as Record<string, unknown>).code,
    "usage",
  );
});

test("Story 8: omp screen --wait-for-text waits for settled text, shows literal keys, and expires naming the text", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const sent = await spawnCli(["omp", "keys", "--run", runId, "--", "hello", "Enter"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(sent.code, 0, sent.stdout + sent.stderr);
  const waited = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "10",
      "--wait-for-text",
      "echo: hello",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(waited.code, 0, waited.stdout + waited.stderr);
  const waitedData = parseJsonObject(waited.stdout).data as Record<string, unknown>;
  assert.equal(waitedData.settled, true);
  assert.equal(waitedData.file, "panes/001-screen.txt");
  assert.ok((waitedData.text as string).includes("echo: hello"), waitedData.text as string);
  assert.deepEqual(waitedData.assertions, []);

  const literal = await spawnCli(
    ["omp", "keys", "--run", runId, "--literal", "--", "C-c"],
    { cwd, env: testEnv.env },
  );
  assert.equal(literal.code, 0, literal.stdout + literal.stderr);
  const visible = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--expect-text",
      "C-c",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(visible.code, 0, visible.stdout + visible.stderr);
  assert.equal(
    (parseJsonObject(visible.stdout).data as Record<string, unknown>).file,
    "panes/002-screen.txt",
  );

  const expired = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "100",
      "--timeout",
      "1",
      "--wait-for-text",
      "never appears",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(expired.code, 1, expired.stdout + expired.stderr);
  const expiredError = parseJsonObject(expired.stdout).error as Record<string, unknown>;
  assert.equal(expiredError.code, "check_failed");
  assert.ok(
    (expiredError.message as string).includes("never appears"),
    expiredError.message as string,
  );
  assert.ok(
    (expiredError.message as string).includes("panes/003-screen.txt"),
    expiredError.message as string,
  );
  const expiredData = expiredError.context as Record<string, unknown>;
  assert.equal(expiredData.settled, false);
  assert.equal(expiredData.file, "panes/003-screen.txt");
  assert.deepEqual(expiredData.assertions, [
    { name: "screen: wait-for-text never appears", passed: false },
  ]);
  assert.ok(existsSync(join(runDir, "evidence", "panes", "003-screen.txt")));
  const assertion = readRecords(join(runDir, "evidence", "events.jsonl"))
    .filter((event) => event.type === "assertion")
    .find((event) => event.name === "screen: wait-for-text never appears");
  assert.ok(assertion, "expiry assertion must be recorded");
  assert.equal(assertion.passed, false);
});

test("Story 8: omp screen --timeout exits 1 with the last capture when the screen keeps changing", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      version: "19.4.0",
      tui: { initial: ["ticker"], onInput: [], redrawEveryMs: 100 },
    },
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const result = await spawnCli(
    ["omp", "screen", "--run", runId, "--settle-ms", "300", "--timeout", "1"],
    { cwd, env: testEnv.env },
  );
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.ok((error.message as string).includes("1"), error.message as string);
  assert.ok(
    (error.message as string).includes("panes/001-screen.txt"),
    error.message as string,
  );
  const errorData = error.context as Record<string, unknown>;
  assert.equal(errorData.settled, false);
  assert.equal(errorData.file, "panes/001-screen.txt");
  assert.ok((errorData.text as string).includes("clock:"), errorData.text as string);
  assert.deepEqual(errorData.assertions, [
    { name: "screen: settled within 1 s", passed: false },
  ]);
  assert.equal(
    readFileSync(join(runDir, "evidence", "panes", "001-screen.txt"), "utf8"),
    errorData.text as string,
  );
  const paneEvent = readRecords(join(runDir, "evidence", "events.jsonl")).find(
    (event) => event.type === "pane",
  );
  assert.ok(paneEvent, "missing pane event");
  assert.equal(paneEvent.settled, false);
});

test("Story 8: omp screen reports a dead tmux server as precondition naming tmux stderr and the evidence fix", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });
  killTmuxServer(launchSocket(data));

  const result = await spawnCli(["omp", "screen", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("no server running"), error.message as string);
  assert.equal(error.fix, `omp-verify evidence --run ${runId}`);
});

test("Story 8: omp stop sends C-c twice and C-d, waits for the pane to exit, kills the server, and writes summary.json", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const socket = launchSocket(data);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  t.after(() => {
    killTmuxServer(socket);
    killRecorded(testEnv.home);
  });

  const screen = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--expect-text",
      "status: idle",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(screen.code, 0, screen.stdout + screen.stderr);

  const dry = await spawnCli(["omp", "stop", "--run", runId, "--dry-run"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  const dryData = parseJsonObject(dry.stdout).data as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(dryData).sort(),
    ["done", "runId", "wouldKillTmux", "wouldSendKeys", "wouldStop"],
  );
  assert.deepEqual(dryData.wouldSendKeys, ["C-c", "C-c", "C-d"]);
  assert.deepEqual(dryData.wouldKillTmux, { socket, window: runId });
  const wouldStop = dryData.wouldStop as Array<Record<string, unknown>>;
  assert.equal(wouldStop.length, 1);
  assert.equal(wouldStop[0]?.pid, panePid);
  assert.equal(wouldStop[0]?.role, "omp");
  assert.equal(wouldStop[0]?.alive, true);
  const serverAfterDry = spawnSync("tmux", ["-L", socket, "has-session"], {
    encoding: "utf8",
  });
  assert.equal(serverAfterDry.status, 0, "dry-run must not kill the tmux server");
  assert.equal(procIdentity(panePid).alive, true, "dry-run must not send keys or stop the pane");

  const stop = await spawnCli(["omp", "stop", "--run", runId, "--timeout", "5"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const stopBody = parseJsonObject(stop.stdout);
  assert.equal(stopBody.ok, true);
  assert.equal(stopBody.command, "omp stop");
  const stopData = stopBody.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(stopData).sort(), ["lane", "ompExit", "runId", "summary"]);
  assert.equal(stopData.runId, runId);
  assert.equal(stopData.lane, "tmux");
  assert.equal(stopData.ompExit, null);
  const summary = stopData.summary as Record<string, unknown>;
  assert.equal(summary.driver, "omp");
  assert.equal(summary.passed, true);
  assert.equal(typeof summary.endedAt, "string");
  assert.deepEqual(summary.assertions, [
    { name: "screen: expect-text status: idle", passed: true },
  ]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(runDir, "evidence", "summary.json"), "utf8")),
    summary,
  );

  const exitEvent = readRecords(join(runDir, "evidence", "events.jsonl")).find(
    (event) => event.type === "omp_exit",
  );
  assert.ok(exitEvent, "missing omp_exit event");
  assert.equal(exitEvent.code, null);
  assert.equal(exitEvent.signal, null);
  assert.equal(exitEvent.lane, "tmux");
  assert.equal(exitEvent.paneExited, true);
  assert.equal(procIdentity(panePid).alive, false, "pane process must have exited");
  const serverCheck = spawnSync("tmux", ["-L", socket, "has-session"], {
    encoding: "utf8",
  });
  assert.notEqual(serverCheck.status, 0, "run tmux server must be stopped");

  const again = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  const againData = parseJsonObject(again.stdout).data as Record<string, unknown>;
  assert.deepEqual(Object.keys(againData).sort(), ["alreadyStopped", "runId", "summary"]);
  assert.equal(againData.alreadyStopped, true);
  assert.deepEqual(againData.summary, summary);
});

test("Story 8: omp stop on a tmux run with a failed assertion and a dead server records omp_exit and a failed summary", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const socket = launchSocket(data);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  t.after(() => {
    killTmuxServer(socket);
    killRecorded(testEnv.home);
  });

  const screen = await spawnCli(
    [
      "omp",
      "screen",
      "--run",
      runId,
      "--settle-ms",
      "200",
      "--timeout",
      "5",
      "--expect-text",
      "never on screen",
    ],
    { cwd, env: testEnv.env },
  );
  assert.equal(screen.code, 1, screen.stdout + screen.stderr);
  killTmuxServer(socket);

  const stop = await spawnCli(["omp", "stop", "--run", runId, "--timeout", "5"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  const stopData = parseJsonObject(stop.stdout).data as Record<string, unknown>;
  assert.equal(stopData.lane, "tmux");
  assert.equal(stopData.ompExit, null);
  const summary = stopData.summary as Record<string, unknown>;
  assert.equal(summary.passed, false);
  assert.deepEqual(summary.assertions, [
    { name: "screen: expect-text never on screen", passed: false },
  ]);
  const exitEvent = readRecords(join(runDir, "evidence", "events.jsonl")).find(
    (event) => event.type === "omp_exit",
  );
  assert.ok(exitEvent, "missing omp_exit event");
  assert.equal(exitEvent.lane, "tmux");
  assert.equal(exitEvent.paneExited, true);
  assert.equal(procIdentity(panePid).alive, false);
});

test("Story 8: omp stop bounds its deadline and tmux key calls", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const socket = launchSocket(data);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  t.after(() => {
    killTmuxServer(socket);
    killRecorded(testEnv.home);
  });
  await waitForRecord(
    launch.recordPath,
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--profile"),
    "fake omp start record",
  );
  const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" })
    .stdout.trim();
  assert.ok(realTmux.length > 0, "tmux must be on PATH");
  const wrapperDir = join(dirname(testEnv.home), "tmux-wrapper");
  mkdirSync(wrapperDir, { recursive: true });
  const wrapper = join(wrapperDir, "tmux");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nif [ "$3" = "send-keys" ]; then\n  exec sleep 2\nfi\nexec ${realTmux} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);

  const startedAt = Date.now();
  const stop = await spawnCli(["omp", "stop", "--run", runId, "--timeout", "1"], {
    cwd,
    env: { ...testEnv.env, PATH: `${wrapperDir}:${process.env.PATH ?? ""}` },
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);
  assert.ok(
    elapsed < 3000,
    `stop took ${elapsed}ms; expected bounded by --timeout 1 plus kill-server time`,
  );
  const stopData = parseJsonObject(stop.stdout).data as Record<string, unknown>;
  assert.equal(stopData.lane, "tmux");
  assert.equal(stopData.ompExit, null);
  const exitEvent = readRecords(join(runDir, "evidence", "events.jsonl")).find(
    (event) => event.type === "omp_exit",
  );
  assert.ok(exitEvent, "missing omp_exit event");
  assert.equal(exitEvent.paneExited, false);
  assert.equal(procIdentity(panePid).alive, false, "kill-server must stop the pane");
});

test("Story 12: omp stop, keys and screen refuse a recorded tmux socket not owned by the run and spare the other server", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const socket = launchSocket(data);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  const otherSocket = `ov-test-other-${runId}`;
  const otherStart = spawnSync(
    "tmux",
    ["-L", otherSocket, "new-session", "-d", "-s", "other", "sleep", "60"],
    { encoding: "utf8" },
  );
  assert.equal(otherStart.status, 0, otherStart.stderr);
  t.after(() => {
    killTmuxServer(otherSocket);
    killTmuxServer(socket);
    killRecorded(testEnv.home);
  });
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const eventsBefore = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : null;
  const tmux = state.tmux as Record<string, unknown>;
  writeFileSync(
    join(runDir, "state.json"),
    JSON.stringify(
      { ...state, tmux: { ...tmux, socket: otherSocket } },
      null,
      2,
    ),
  );

  for (const args of [
    ["omp", "stop", "--run", runId, "--timeout", "1"],
    ["omp", "keys", "--run", runId, "--", "hello", "Enter"],
    ["omp", "screen", "--run", runId],
  ]) {
    const result = await spawnCli(args, { cwd, env: testEnv.env });
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as { code: string; message: string; fix: string };
    assert.equal(error.code, "precondition");
    assert.equal(
      error.message,
      `Refusing tmux socket not owned by this run: ${otherSocket}`,
    );
    assert.equal(
      error.fix,
      "edit the run's state.json or stop the process manually",
    );
    const otherCheck = spawnSync(
      "tmux",
      ["-L", otherSocket, "has-session", "-t", "other"],
      { encoding: "utf8" },
    );
    assert.equal(
      otherCheck.status,
      0,
      `${args.join(" ")} must leave the other tmux server alive: ${otherCheck.stderr}`,
    );
    assert.equal(
      procIdentity(panePid).alive,
      true,
      `${args.join(" ")} must leave the run's pane alive`,
    );
  }
  const eventsAfter = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : null;
  assert.equal(eventsAfter, eventsBefore);
});

test("Story 12: cleanup stops a tmux run's pane and kills only its own server, leaving ov-test-other running", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = join(testEnv.home, "runs", runId);
  const socket = launchSocket(data);
  const state = readState(runDir);
  const panePid = (state.pids as Array<Record<string, unknown>>)[0]?.pid as number;
  const otherStart = spawnSync(
    "tmux",
    ["-L", "ov-test-other", "new-session", "-d", "-s", "other", "sleep", "60"],
    { encoding: "utf8" },
  );
  assert.equal(otherStart.status, 0, otherStart.stderr);
  t.after(() => {
    killTmuxServer("ov-test-other");
    killTmuxServer(socket);
    killRecorded(testEnv.home);
  });

  const cleanup = await spawnCli(["cleanup", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  const cleanupData = parseJsonObject(cleanup.stdout).data as Record<string, unknown>;
  assert.equal(cleanupData.done, true);
  assert.equal(existsSync(data.scratchDir as string), false, "scratch must be removed");
  assert.equal(existsSync(data.profile as string), false, "profile must be removed");
  assert.ok(existsSync(join(runDir, "evidence", "events.jsonl")), "evidence must be kept");
  assert.equal(typeof readState(runDir).cleanedAt, "string");
  assert.equal(procIdentity(panePid).alive, false, "pane process must be stopped");
  const runServerCheck = spawnSync("tmux", ["-L", socket, "has-session"], {
    encoding: "utf8",
  });
  assert.notEqual(runServerCheck.status, 0, "run tmux server must be killed");
  const otherCheck = spawnSync(
    "tmux",
    ["-L", "ov-test-other", "has-session", "-t", "other"],
    { encoding: "utf8" },
  );
  assert.equal(otherCheck.status, 0, "ov-test-other server must survive cleanup");
});

test("Story 8: tmux runs reject prompt, state and subagents --live with usage naming the lane, and tools/subagents return empty lists", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  for (const args of [
    ["omp", "prompt", "--run", runId, "--", "hello"],
    ["omp", "state", "--run", runId],
    ["omp", "subagents", "--run", runId, "--live"],
  ]) {
    const result = await spawnCli(args, { cwd, env: testEnv.env });
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.ok((error.message as string).includes("tmux"), error.message as string);
    if (args[1] !== "subagents") {
      assert.equal(error.fix, `omp-verify omp screen --run ${runId}`);
    }
  }

  const tools = await spawnCli(["omp", "tools", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(tools.code, 0, tools.stdout + tools.stderr);
  const toolsBody = parseJsonObject(tools.stdout);
  assert.equal(toolsBody.command, "omp tools");
  assert.deepEqual(toolsBody.data, { runId, calls: [] });

  const subagents = await spawnCli(["omp", "subagents", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(subagents.code, 0, subagents.stdout + subagents.stderr);
  const subagentsBody = parseJsonObject(subagents.stdout);
  assert.equal(subagentsBody.command, "omp subagents");
  assert.deepEqual(subagentsBody.data, { runId, subagents: [], progressFrames: {} });
});

test("Story 6: omp state --history on a tmux run returns an empty snapshot list while plain state rejects the lane", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  t.after(() => {
    killTmuxServer(launchSocket(data));
    killRecorded(testEnv.home);
  });

  const history = await spawnCli(["omp", "state", "--run", runId, "--history"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(history.code, 0, history.stdout + history.stderr);
  const historyBody = parseJsonObject(history.stdout);
  assert.equal(historyBody.ok, true);
  assert.equal(historyBody.command, "omp state");
  assert.deepEqual(historyBody.data, { runId, snapshots: [] });

  const plain = await spawnCli(["omp", "state", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(plain.code, 2, plain.stdout + plain.stderr);
  const plainError = parseJsonObject(plain.stdout).error as Record<string, unknown>;
  assert.equal(plainError.code, "usage");
  assert.ok((plainError.message as string).includes('"tmux"'), plainError.message as string);
  assert.equal(plainError.fix, `omp-verify omp screen --run ${runId}`);
});

test("Story 8: omp keys and omp screen on an rpc run point at omp prompt", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  t.after(() => killRecorded(testEnv.home));

  for (const args of [
    ["omp", "keys", "--run", runId, "--", "Enter"],
    ["omp", "screen", "--run", runId],
  ]) {
    const result = await spawnCli(args, { cwd, env: testEnv.env });
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    const error = parseJsonObject(result.stdout).error as Record<string, unknown>;
    assert.equal(error.code, "usage");
    assert.ok((error.message as string).includes('"rpc"'), error.message as string);
    assert.equal(error.fix, `omp-verify omp prompt --run ${runId}`);
  }
});

test("Story 15: omp help lists keys and screen and documents settle, deadline and a status-line example", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const groupResult = await spawnCli(["omp", "--help"], { cwd, env: testEnv.env });
  assert.equal(groupResult.code, 0, groupResult.stdout + groupResult.stderr);
  const groupData = parseJsonObject(groupResult.stdout).data as Record<string, unknown>;
  const subcommands = groupData.subcommands as Array<{ name: string }>;
  const names = subcommands.map((entry) => entry.name);
  assert.ok(names.includes("keys"));
  assert.ok(names.includes("screen"));
  assert.deepEqual(names, [...names].sort());

  const keysResult = await spawnCli(["omp", "keys", "--help"], { cwd, env: testEnv.env });
  assert.equal(keysResult.code, 0, keysResult.stdout + keysResult.stderr);
  const keysHelp = parseJsonObject(keysResult.stdout).data as Record<string, unknown>;
  const keysText = JSON.stringify(keysHelp);
  assert.match(keysText, /settle/i);
  assert.match(keysText, /timeout/i);
  assert.match(keysText, /expect-text/);
  assert.match(keysText, /status: ready/);
  const keysExamples = keysHelp.examples as string[];
  assert.ok(keysExamples.length >= 1);
  assert.ok(keysExamples.every((example) => example.startsWith("omp-verify omp keys")));

  const screenResult = await spawnCli(["omp", "screen", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(screenResult.code, 0, screenResult.stdout + screenResult.stderr);
  const screenHelp = parseJsonObject(screenResult.stdout).data as Record<string, unknown>;
  const screenText = JSON.stringify(screenHelp);
  assert.match(screenText, /settle/i);
  assert.match(screenText, /timeout/i);
  assert.match(screenText, /status: ready/);
  const screenOptions = screenHelp.options as Array<{ name: string; default: unknown }>;
  for (const name of [
    "--run",
    "--settle-ms",
    "--timeout",
    "--label",
    "--expect-text",
    "--expect-regex",
    "--wait-for-text",
  ]) {
    assert.ok(screenOptions.some((option) => option.name === name), `missing ${name}`);
  }
  assert.equal(screenOptions.find((option) => option.name === "--settle-ms")?.default, 500);
  assert.equal(screenOptions.find((option) => option.name === "--timeout")?.default, 30);
  const screenExamples = screenHelp.examples as string[];
  assert.ok(screenExamples.length >= 1);
  assert.ok(
    screenExamples.every((example) => example.startsWith("omp-verify omp screen")),
  );

  const launchResult = await spawnCli(["omp", "launch", "--help"], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(launchResult.code, 0, launchResult.stdout + launchResult.stderr);
  const launchHelp = parseJsonObject(launchResult.stdout).data as Record<string, unknown>;
  const launchText = JSON.stringify(launchHelp);
  assert.match(launchText, /no run host/i);
  assert.match(launchText, /--max-time/);
  assert.match(launchText, /cleanup/);
  const launchOptions = launchHelp.options as Array<{ name: string; default: unknown }>;
  assert.equal(launchOptions.find((option) => option.name === "--lane")?.default, "rpc");
  assert.equal(launchOptions.find((option) => option.name === "--cols")?.default, 200);
  assert.equal(launchOptions.find((option) => option.name === "--rows")?.default, 50);
});

test("Story 8: omp launch --lane tmux refuses a missing tmux before creating a run directory", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const pathDir = join(dirname(testEnv.home), "path-without-tmux");
  mkdirSync(pathDir, { recursive: true });
  symlinkSync(process.execPath, join(pathDir, "node"));
  for (const tool of ["/usr/bin/realpath", "/usr/bin/readlink", "/usr/bin/dirname"]) {
    if (existsSync(tool)) {
      symlinkSync(tool, join(pathDir, tool.slice(tool.lastIndexOf("/") + 1)));
    }
  }
  const result = await spawnCli(
    ["omp", "launch", "--lane", "tmux", "--omp-bin", FAKE_OMP_BIN],
    { cwd, env: { ...testEnv.env, PATH: pathDir } },
  );
  assert.equal(result.code, 2, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  assert.ok((error.message as string).includes("tmux"), error.message as string);
  assert.equal(error.fix, "install tmux (apt install tmux)");
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});
