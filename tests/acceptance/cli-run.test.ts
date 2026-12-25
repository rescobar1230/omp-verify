import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BIN_PATH,
  baseEnv,
  killRecorded,
  parseJsonObject,
  spawnCli,
  withTempDir,
} from "../helpers.ts";

const RUN_ID_PATTERN = /^ov-\d{14}-[0-9a-f]{6}$/;

interface RunFiles {
  added: string[];
  modified: string[];
  deleted: string[];
}

interface RunData {
  runId: string;
  runDir: string;
  evidenceDir: string;
  command: string[];
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  files: RunFiles;
  durationMs: number;
}

async function setupDir(dir: string): Promise<{ home: string; caller: string }> {
  const home = join(dir, "home");
  const caller = join(dir, "caller");
  mkdirSync(caller, { recursive: true });
  return { home, caller };
}

test("Story 10: cli run executes a command in scratch and returns the full result", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const result = await spawnCli(
      [
        "cli",
        "run",
        "--",
        "sh",
        "-c",
        "echo hi; echo err >&2; echo x > out.txt; exit 3",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.command, "cli run");
    const data = body.data as unknown as RunData;
    assert.deepEqual(Object.keys(data).sort(), [
      "command",
      "cwd",
      "durationMs",
      "evidenceDir",
      "exitCode",
      "files",
      "runDir",
      "runId",
      "signal",
      "stderr",
      "stdout",
      "timedOut",
    ]);
    assert.match(data.runId, RUN_ID_PATTERN);
    assert.equal(data.runDir, join(home, "runs", data.runId));
    assert.equal(data.evidenceDir, join(data.runDir, "evidence"));
    assert.equal(data.cwd, join(data.runDir, "scratch"));
    assert.deepEqual(data.command, [
      "sh",
      "-c",
      "echo hi; echo err >&2; echo x > out.txt; exit 3",
    ]);
    assert.equal(data.exitCode, 3);
    assert.equal(data.signal, null);
    assert.equal(data.timedOut, false);
    assert.equal(data.stdout, "hi\n");
    assert.equal(data.stderr, "err\n");
    assert.deepEqual(data.files, { added: ["out.txt"], modified: [], deleted: [] });
    assert.equal(typeof data.durationMs, "number");
    assert.ok(data.durationMs >= 0);
    assert.ok(existsSync(join(data.cwd, "out.txt")));
    assert.ok(existsSync(join(data.cwd, "out.txt")) && existsSync(data.runDir));
    assert.deepEqual(readdirSync(caller), []);
  });
});

test("Story 10: cli run --seed copies the seed directory into scratch and diffs files", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const seed = join(dir, "seed");
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, "keep.txt"), "keep\n");
    writeFileSync(join(seed, "mod.txt"), "orig\n");
    writeFileSync(join(seed, "del.txt"), "gone\n");
    const result = await spawnCli(
      [
        "cli",
        "run",
        "--seed",
        seed,
        "--",
        "sh",
        "-c",
        "cat keep.txt; echo changed > mod.txt; rm del.txt; echo new > new.txt",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as unknown as RunData;
    assert.equal(data.stdout, "keep\n");
    assert.deepEqual(data.files, {
      added: ["new.txt"],
      modified: ["mod.txt"],
      deleted: ["del.txt"],
    });
    assert.equal(readFileSync(join(data.cwd, "keep.txt"), "utf8"), "keep\n");
  });
});

test("Story 10: cli run scrubs the child environment to the allowlist plus requested variables", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const env = { ...baseEnv(home), OV_SECRET: "1" };

    const scrubbed = await spawnCli(
      [
        "cli",
        "run",
        "--env",
        "CUSTOM=abc",
        "--",
        "sh",
        "-c",
        'printf "%s|%s" "${OV_SECRET-absent}" "${CUSTOM-absent}"',
      ],
      { cwd: caller, env },
    );
    assert.equal(scrubbed.code, 0, scrubbed.stderr);
    const scrubbedBody = parseJsonObject(scrubbed.stdout);
    const scrubbedData = scrubbedBody.data as unknown as RunData;
    assert.equal(scrubbedData.stdout, "absent|abc");
    assert.equal(scrubbedData.stderr, "");

    const passed = await spawnCli(
      [
        "cli",
        "run",
        "--pass-env",
        "OV_SECRET",
        "--",
        "sh",
        "-c",
        'printf "%s" "${OV_SECRET-absent}"',
      ],
      { cwd: caller, env },
    );
    assert.equal(passed.code, 0, passed.stderr);
    const passedBody = parseJsonObject(passed.stdout);
    const passedData = passedBody.data as unknown as RunData;
    assert.equal(passedData.stdout, "1");

    const paths = await spawnCli(
      ["cli", "run", "--", "sh", "-c", 'printf "%s\\n%s" "$HOME" "$TMPDIR"'],
      { cwd: caller, env },
    );
    assert.equal(paths.code, 0, paths.stderr);
    const pathsBody = parseJsonObject(paths.stdout);
    const pathsData = pathsBody.data as unknown as RunData;
    const [childHome, childTmpdir] = pathsData.stdout.split("\n");
    assert.ok(childHome?.startsWith(pathsData.cwd), pathsData.stdout);
    assert.ok(childTmpdir?.startsWith(pathsData.cwd), pathsData.stdout);
  });
});

test("Story 10: cli run refuses --env and --pass-env overrides of HOME and TMPDIR before creating a run", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const env = { ...baseEnv(home), HOME: "/caller/home", TMPDIR: "/caller/tmp" };
    const cases: Array<{ option: string; value: string; name: string }> = [
      { option: "--env", value: "HOME=/tmp/escape", name: "HOME" },
      { option: "--env", value: "TMPDIR=/tmp/escape", name: "TMPDIR" },
      { option: "--pass-env", value: "HOME", name: "HOME" },
      { option: "--pass-env", value: "TMPDIR", name: "TMPDIR" },
    ];
    for (const { option, value, name } of cases) {
      const result = await spawnCli(
        ["cli", "run", option, value, "--", "sh", "-c", "echo should-not-run"],
        { cwd: caller, env },
      );
      assert.equal(
        result.code,
        2,
        `${option} ${value}: ${result.stdout}${result.stderr}`,
      );
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      assert.equal(body.command, "cli run");
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "usage");
      assert.ok(String(error.message).includes(name), String(error.message));
      assert.equal(error.fix, "omp-verify cli run --help");
      assert.ok(!result.stdout.includes("should-not-run"));
      assert.ok(!existsSync(join(home, "runs")), `no run dir for ${option} ${value}`);
      assert.deepEqual(readdirSync(caller), []);
    }
  });
});

test("Story 10: cli run --timeout kills a long command and fails with check_failed", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const result = await spawnCli(
      ["cli", "run", "--timeout", "1", "--", "sh", "-c", "echo $$; sleep 30; echo survived"],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 1, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    assert.equal(typeof error.fix, "string");
    const data = error.context as unknown as RunData;
    assert.equal(data.timedOut, true);
    assert.match(data.runId, RUN_ID_PATTERN);
    // Killed, not finished: the command died by the timeout's SIGTERM before its last line.
    assert.equal(data.signal, "SIGTERM");
    assert.equal(data.exitCode, null);
    assert.ok(!data.stdout.includes("survived"), data.stdout);
    const pid = Number(data.stdout.trim());
    assert.ok(Number.isInteger(pid) && pid > 0, data.stdout);
    // The whole process group is gone: no `sleep` survives the shell.
    assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
    // The run record reports the 1 s cap it enforced.
    const summary = JSON.parse(readFileSync(join(data.evidenceDir, "summary.json"), "utf8")) as {
      commands: { timedOut: boolean }[];
      assertions: { name: string; passed: boolean; detail: string }[];
    };
    assert.deepEqual(summary.commands.map((c) => c.timedOut), [true]);
    assert.deepEqual(summary.assertions, [
      { name: "timeout", passed: false, detail: "exceeded 1s" },
    ]);
    assert.deepEqual(readdirSync(caller), []);
  });
});

test("Story 10: cli run --pty runs the command on a TTY with empty stderr", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const result = await spawnCli(
      [
        "cli",
        "run",
        "--pty",
        "--",
        "node",
        "-e",
        "console.log(process.stdout.isTTY)",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as unknown as RunData;
    assert.equal(data.exitCode, 0);
    assert.equal(data.stdout.trim(), "true");
    assert.equal(data.stderr, "");
    assert.deepEqual(data.files, { added: [], modified: [], deleted: [] });
    assert.deepEqual(readdirSync(caller), []);
  });
});

test("Story 10: cli run --expect-exit mismatch exits 1 with data in error context", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const result = await spawnCli(
      ["cli", "run", "--expect-exit", "0", "--", "sh", "-c", "exit 3"],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 1, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    const message = String(error.message).toLowerCase();
    assert.ok(message.includes("expected"), message);
    assert.ok(message.includes("actual"), message);
    assert.ok(message.includes("0"), message);
    assert.ok(message.includes("3"), message);
    assert.equal(typeof error.fix, "string");
    const data = error.context as unknown as RunData;
    assert.match(data.runId, RUN_ID_PATTERN);
    assert.equal(data.exitCode, 3);
    assert.equal(data.timedOut, false);
    assert.deepEqual(data.files, { added: [], modified: [], deleted: [] });

    const matching = await spawnCli(
      ["cli", "run", "--expect-exit", "3", "--", "sh", "-c", "exit 3"],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(matching.code, 0, matching.stderr);
    const matchingBody = parseJsonObject(matching.stdout);
    assert.equal(matchingBody.ok, true);
    assert.equal((matchingBody.data as unknown as RunData).exitCode, 3);
  });
});

test("Story 10: cli run exits 2 precondition when the command cannot be spawned", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const missing = "ov-definitely-missing-command";
    for (const extra of [[], ["--pty"]]) {
      const result = await spawnCli(
        ["cli", "run", ...extra, "--", missing],
        { cwd: caller, env: baseEnv(home) },
      );
      assert.equal(result.code, 2, `args ${extra.join(" ")}: ${result.stderr}`);
      const body = parseJsonObject(result.stdout);
      assert.equal(body.ok, false);
      const error = body.error as Record<string, unknown>;
      assert.equal(error.code, "precondition");
      assert.ok(String(error.message).includes(missing), String(error.message));
      const fix = String(error.fix);
      assert.ok(fix.includes("PATH"), fix);
      assert.ok(fix.includes("--pass-env PATH"), fix);
    }
  });
});

test("Story 11: cli run writes event log, summary and state under the run directory", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const result = await spawnCli(
      ["cli", "run", "--", "sh", "-c", "echo out; exit 4"],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    const data = body.data as unknown as RunData;
    assert.ok(data.evidenceDir.startsWith(join(home, "runs")));
    assert.ok(!data.evidenceDir.startsWith(caller));
    assert.deepEqual(readdirSync(caller), []);

    const eventsPath = join(data.evidenceDir, "events.jsonl");
    const summaryPath = join(data.evidenceDir, "summary.json");
    const statePath = join(data.runDir, "state.json");
    assert.ok(existsSync(eventsPath));
    assert.ok(existsSync(summaryPath));
    assert.ok(existsSync(statePath));

    const events = readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      events.map((event) => event.type),
      ["run_start", "process_exit", "files"],
    );
    for (const event of events) {
      assert.equal(typeof event.at, "string");
      assert.equal(event.runId, data.runId);
    }
    assert.equal(events[1]?.exitCode, 4);
    assert.equal(events[1]?.timedOut, false);

    const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(summary).sort(), [
      "assertions",
      "commands",
      "driver",
      "driverVersion",
      "endedAt",
      "model",
      "ompVersion",
      "passed",
      "runId",
      "spendUsd",
      "startedAt",
    ]);
    assert.equal(summary.runId, data.runId);
    assert.equal(summary.driver, "cli");
    assert.equal(summary.driverVersion, "0.1.0");
    assert.equal(typeof summary.startedAt, "string");
    assert.equal(typeof summary.endedAt, "string");
    assert.deepEqual(summary.commands, [
      { command: ["sh", "-c", "echo out; exit 4"], exitCode: 4, timedOut: false },
    ]);
    assert.ok(Array.isArray(summary.assertions));
    assert.equal(summary.passed, true);
    assert.equal(summary.ompVersion, null);
    assert.equal(summary.model, null);
    assert.equal(summary.spendUsd, null);

    const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(state).sort(), [
      "createdAt",
      "evidenceDir",
      "kind",
      "pids",
      "profile",
      "runId",
      "scratchDir",
      "tmux",
    ]);
    assert.equal(state.runId, data.runId);
    assert.equal(state.kind, "cli");
    assert.equal(typeof state.createdAt, "string");
    assert.equal(state.scratchDir, data.cwd);
    assert.equal(state.evidenceDir, data.evidenceDir);
    assert.deepEqual(state.pids, []);
    assert.equal(state.tmux, null);
    assert.equal(state.profile, null);
  });
});

test("Story 10: cli run --timeout SIGKILLs TERM-ignoring descendants even after the main child closes", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const command = `(trap "" TERM; sleep 30) >/dev/null 2>&1 & echo $! > pid; sleep 30`;
    const result = await spawnCli(
      ["cli", "run", "--timeout", "1", "--", "sh", "-c", command],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 1, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    const data = error.context as unknown as RunData;
    assert.equal(data.timedOut, true);
    const pid = Number(readFileSync(join(data.cwd, "pid"), "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `bad pid: ${pid}`);

    let alive = true;
    try {
      // Integration test against OS process signals: real clock polling is required.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      }
    } finally {
      if (alive) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    assert.equal(alive, false, `descendant pid ${pid} survived the timeout`);
  });
});

test("Story 10: cli run --pty resolves script against scratch, not the caller cwd", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    mkdirSync(join(caller, "bin"), { recursive: true });
    const poison = join(caller, "bin", "script");
    writeFileSync(poison, "#!/bin/sh\necho caller-script\n");
    chmodSync(poison, 0o755);
    const realPath = process.env.PATH ?? "";

    const result = await spawnCli(
      [
        "cli",
        "run",
        "--pty",
        "--env",
        `PATH=bin:${realPath}`,
        "--",
        "sh",
        "-c",
        "printf ok",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(result.code, 0, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, true);
    const data = body.data as unknown as RunData;
    assert.equal(data.stdout.trim(), "ok");
    assert.equal(data.stderr, "");
  });
});

test("Story 10: cli run --pty resolves relative and empty PATH entries against scratch", async () => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const seed = join(dir, "seed");
    mkdirSync(join(seed, "bin"), { recursive: true });
    const binTool = join(seed, "bin", "seeded-tool");
    writeFileSync(binTool, "#!/bin/sh\necho seeded-ok\n");
    chmodSync(binTool, 0o755);
    const rootTool = join(seed, "root-tool");
    writeFileSync(rootTool, "#!/bin/sh\necho root-ok\n");
    chmodSync(rootTool, 0o755);
    const realPath = process.env.PATH ?? "";

    const relative = await spawnCli(
      [
        "cli",
        "run",
        "--pty",
        "--seed",
        seed,
        "--env",
        `PATH=bin:${realPath}`,
        "--",
        "seeded-tool",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(relative.code, 0, relative.stderr);
    const relativeBody = parseJsonObject(relative.stdout);
    assert.equal(relativeBody.ok, true);
    const relativeData = relativeBody.data as unknown as RunData;
    assert.equal(relativeData.stdout.trim(), "seeded-ok");
    assert.equal(relativeData.stderr, "");

    const emptyEntry = await spawnCli(
      [
        "cli",
        "run",
        "--pty",
        "--seed",
        seed,
        "--env",
        `PATH=:${realPath}`,
        "--",
        "root-tool",
      ],
      { cwd: caller, env: baseEnv(home) },
    );
    assert.equal(emptyEntry.code, 0, emptyEntry.stderr);
    const emptyBody = parseJsonObject(emptyEntry.stdout);
    assert.equal(emptyBody.ok, true);
    const emptyData = emptyBody.data as unknown as RunData;
    assert.equal(emptyData.stdout.trim(), "root-ok");
    assert.equal(emptyData.stderr, "");
  });
});

test("Story 17: cleanup kills the command group after cli run is killed mid-command", async (t) => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const pidFile = join(dir, "child.pid");
    const runsDir = join(home, "runs");
    const env = baseEnv(home);
    const cliRun = spawn(
      BIN_PATH,
      [
        "cli",
        "run",
        "--timeout",
        "60",
        "--",
        "sh",
        "-c",
        `echo "$$" > ${JSON.stringify(pidFile)}; exec sleep 60`,
      ],
      {
        cwd: caller,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    cliRun.stdout.resume();
    cliRun.stderr.resume();
    let childPid: number | null = null;
    const killChild = (): void => {
      if (childPid === null) {
        return;
      }
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {
        // Process group already gone.
      }
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // Process already gone.
      }
    };
    t.after(() => {
      killRecorded(home);
      killChild();
      if (cliRun.exitCode === null && cliRun.signalCode === null) {
        cliRun.kill("SIGKILL");
      }
    });

    // Integration test against OS processes: real deadline polling is required.
    const deadline = Date.now() + 10000;
    let runId: string | null = null;
    let entry: Record<string, unknown> | null = null;
    while (
      Date.now() < deadline &&
      (childPid === null || runId === null || entry === null)
    ) {
      if (childPid === null && existsSync(pidFile)) {
        const parsedPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(parsedPid) && parsedPid > 0) {
          childPid = parsedPid;
        }
      }
      if (existsSync(runsDir)) {
        const names = readdirSync(runsDir).filter((name) =>
          existsSync(join(runsDir, name, "state.json")),
        );
        if (names.length === 1) {
          runId = names[0] ?? null;
          const state = JSON.parse(
            readFileSync(join(runsDir, names[0] ?? "", "state.json"), "utf8"),
          ) as { pids?: unknown };
          if (entry === null && Array.isArray(state.pids) && state.pids.length > 0) {
            entry = state.pids[0] as Record<string, unknown>;
          }
        }
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.ok(childPid !== null, "command child wrote its pid file");
    assert.ok(runId !== null, "cli run state.json appeared");
    assert.ok(entry !== null, "cli run recorded the command pid in state.json");
    assert.equal(entry.pid, childPid);
    assert.equal(entry.pgid, childPid);
    assert.equal(entry.role, "command");
    assert.equal(typeof entry.startTime, "string");
    assert.ok((entry.startTime as string).length > 0);

    const { promise: closed, resolve: closeResolved } =
      Promise.withResolvers<void>();
    if (cliRun.exitCode !== null || cliRun.signalCode !== null) {
      closeResolved();
    } else {
      cliRun.once("close", () => closeResolved());
    }
    const { promise: closeTimeout, reject: rejectCloseTimeout } =
      Promise.withResolvers<never>();
    const closeTimer = setTimeout(
      () => rejectCloseTimeout(new Error("cli run did not exit after SIGKILL")),
      5000,
    );
    cliRun.kill("SIGKILL");
    try {
      await Promise.race([closed, closeTimeout]);
    } finally {
      clearTimeout(closeTimer);
    }

    const cleaned = await spawnCli(["cleanup", "--run", runId], { cwd: caller, env });
    assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);

    const goneDeadline = Date.now() + 10000;
    let alive = true;
    while (Date.now() < goneDeadline) {
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.equal(alive, false, `command pid ${childPid} survived cleanup`);
  });
});

test("Story 17: cleanup during a live cli run keeps cleanedAt and cli run exits with a VerifyError", async (t) => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const env = {
      OMP_VERIFY_HOME: home,
      OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
    };
    const pidFile = join(dir, "child.pid");
    const grandchildPidFile = join(dir, "grandchild.pid");
    const stopFile = join(dir, "grandchild.stop");
    const script = join(dir, "hang.js");
    writeFileSync(
      script,
      [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        "const [pidFile, grandchildPidFile, stopFile] = process.argv.slice(2);",
        "fs.writeFileSync(pidFile, String(process.pid));",
        'const grandchild = spawn(process.execPath, ["-e", "const fs = require(\\"node:fs\\"); const stop = process.env.STOP_FILE; setInterval(() => { if (fs.existsSync(stop)) process.exit(0); }, 25);"], { detached: true, stdio: "inherit", env: { ...process.env, STOP_FILE: stopFile } });',
        "fs.writeFileSync(grandchildPidFile, String(grandchild.pid));",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const runsDir = join(home, "runs");
    const cliRun = spawn(
      BIN_PATH,
      [
        "cli",
        "run",
        "--expect-exit",
        "0",
        "--",
        process.execPath,
        script,
        pidFile,
        grandchildPidFile,
        stopFile,
      ],
      {
        cwd: caller,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    cliRun.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    cliRun.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    let childPid: number | null = null;
    let grandchildPid: number | null = null;
    const killProcessGroup = (pid: number | null): void => {
      if (pid === null) {
        return;
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process group already gone.
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already gone.
      }
    };
    t.after(() => {
      try {
        writeFileSync(stopFile, "");
      } catch {
        // Temp dir already gone.
      }
      killRecorded(home);
      killProcessGroup(childPid);
      killProcessGroup(grandchildPid);
      if (cliRun.exitCode === null && cliRun.signalCode === null) {
        cliRun.kill("SIGKILL");
      }
    });

    // Integration test against OS processes: real deadline polling is required.
    const deadline = Date.now() + 10000;
    let runId: string | null = null;
    let entry: Record<string, unknown> | null = null;
    while (
      Date.now() < deadline &&
      (childPid === null ||
        grandchildPid === null ||
        runId === null ||
        entry === null)
    ) {
      if (childPid === null && existsSync(pidFile)) {
        const parsedPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(parsedPid) && parsedPid > 0) {
          childPid = parsedPid;
        }
      }
      if (grandchildPid === null && existsSync(grandchildPidFile)) {
        const parsedPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
        if (Number.isInteger(parsedPid) && parsedPid > 0) {
          grandchildPid = parsedPid;
        }
      }
      if (existsSync(runsDir)) {
        const names = readdirSync(runsDir).filter((name) =>
          existsSync(join(runsDir, name, "state.json")),
        );
        if (names.length === 1) {
          runId = names[0] ?? null;
          const state = JSON.parse(
            readFileSync(join(runsDir, names[0] ?? "", "state.json"), "utf8"),
          ) as { pids?: unknown };
          if (entry === null && Array.isArray(state.pids) && state.pids.length > 0) {
            entry = state.pids[0] as Record<string, unknown>;
          }
        }
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.ok(childPid !== null, "command child wrote its pid file");
    assert.ok(grandchildPid !== null, "detached grandchild wrote its pid file");
    assert.ok(runId !== null, "cli run state.json appeared");
    assert.ok(entry !== null, "cli run recorded the command pid in state.json");
    assert.equal(entry.pid, childPid);
    assert.equal(entry.role, "command");

    const cleaned = await spawnCli(["cleanup", "--run", runId], { cwd: caller, env });
    assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);

    writeFileSync(stopFile, "");
    const grandchildDeadline = Date.now() + 10000;
    let grandchildAlive = true;
    while (Date.now() < grandchildDeadline) {
      try {
        process.kill(grandchildPid, 0);
      } catch {
        grandchildAlive = false;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.equal(grandchildAlive, false, `grandchild pid ${grandchildPid} stayed alive`);

    const { promise: closed, resolve: closeResolved } = Promise.withResolvers<void>();
    if (cliRun.exitCode !== null || cliRun.signalCode !== null) {
      closeResolved();
    } else {
      cliRun.once("close", () => closeResolved());
    }
    const { promise: closeTimeout, reject: rejectCloseTimeout } =
      Promise.withResolvers<never>();
    const closeTimer = setTimeout(
      () => rejectCloseTimeout(new Error("cli run did not exit after cleanup")),
      10000,
    );
    try {
      await Promise.race([closed, closeTimeout]);
    } finally {
      clearTimeout(closeTimer);
    }

    const runDir = join(runsDir, runId);
    const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as {
      cleanedAt?: unknown;
      pids?: Array<{ pid?: unknown; role?: unknown }>;
    };
    assert.equal(typeof state.cleanedAt, "string", JSON.stringify(state));
    assert.equal(existsSync(join(runDir, "scratch")), false);

    assert.equal(cliRun.exitCode, 1, stderr);
    const body = parseJsonObject(stdout);
    assert.equal(body.ok, false);
    assert.equal(body.command, "cli run");
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    const message = String(error.message);
    assert.ok(message.includes("Expected exit code 0"), message);
    assert.equal(message.includes("Unexpected error"), false);
    const data = error.context as Record<string, unknown>;
    assert.equal(data.exitCode, null);
    assert.equal(data.signal, "SIGTERM");
    assert.equal(data.timedOut, false);
    const pids = state.pids ?? [];
    assert.equal(
      pids.some((entry) => entry.role === "command"),
      false,
      JSON.stringify(state),
    );
  });
});

test("Story 12: concurrent cleanup and cli run keep cleanedAt and drop the command entry (D93)", async (t) => {
  await withTempDir(async (dir) => {
    const { home, caller } = await setupDir(dir);
    const env = {
      OMP_VERIFY_HOME: home,
      OMP_VERIFY_PROFILES_DIR: join(dir, "profiles"),
    };
    const runsDir = join(home, "runs");
    const trackedChildren: ChildProcess[] = [];
    const trackedPids: number[] = [];
    const killGroup = (pid: number): void => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process group already gone.
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already gone.
      }
    };
    t.after(() => {
      killRecorded(home);
      for (const pid of trackedPids) {
        killGroup(pid);
      }
      for (const child of trackedChildren) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    });

    for (let iteration = 0; iteration < 10; iteration++) {
      const pidFile = join(dir, `child-${iteration}.pid`);
      const beforeRuns = existsSync(runsDir)
        ? new Set(readdirSync(runsDir))
        : new Set<string>();
      const cliRun = spawn(
        BIN_PATH,
        [
          "cli",
          "run",
          "--",
          "sh",
          "-c",
          `echo $$ > ${JSON.stringify(pidFile)}; sleep 0.3`,
        ],
        {
          cwd: caller,
          env: { ...process.env, ...env },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      trackedChildren.push(cliRun);
      let stdout = "";
      let stderr = "";
      cliRun.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      cliRun.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });

      // Integration test against OS processes: real deadline polling is required.
      const deadline = Date.now() + 10000;
      let childPid: number | null = null;
      let runId: string | null = null;
      let commandEntry: Record<string, unknown> | null = null;
      while (
        Date.now() < deadline &&
        (childPid === null || runId === null || commandEntry === null)
      ) {
        if (childPid === null && existsSync(pidFile)) {
          const parsedPid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            childPid = parsedPid;
            trackedPids.push(parsedPid);
          }
        }
        if (existsSync(runsDir)) {
          const names = readdirSync(runsDir).filter(
            (name) =>
              !beforeRuns.has(name) &&
              existsSync(join(runsDir, name, "state.json")),
          );
          if (names.length === 1) {
            runId = names[0] ?? null;
            const state = JSON.parse(
              readFileSync(join(runsDir, names[0] ?? "", "state.json"), "utf8"),
            ) as { pids?: unknown };
            if (Array.isArray(state.pids)) {
              const found = state.pids.find(
                (entry) =>
                  typeof entry === "object" &&
                  entry !== null &&
                  (entry as Record<string, unknown>).role === "command",
              );
              if (found !== undefined) {
                commandEntry = found as Record<string, unknown>;
              }
            }
          }
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
      }
      assert.ok(childPid !== null, `iteration ${iteration}: command child wrote its pid file`);
      assert.ok(runId !== null, `iteration ${iteration}: cli run state.json appeared`);
      assert.ok(commandEntry !== null, `iteration ${iteration}: command entry recorded`);
      const iterationRunId = runId;

      const cleanup = spawnCli(["cleanup", "--run", iterationRunId], {
        cwd: caller,
        env,
      });

      const closed = Promise.withResolvers<void>();
      if (cliRun.exitCode !== null || cliRun.signalCode !== null) {
        closed.resolve();
      } else {
        cliRun.once("close", () => closed.resolve());
      }
      const closeTimeout = Promise.withResolvers<never>();
      const closeTimer = setTimeout(
        () => closeTimeout.reject(new Error(`iteration ${iteration}: cli run did not exit`)),
        10000,
      );
      try {
        await Promise.race([closed.promise, closeTimeout.promise]);
      } finally {
        clearTimeout(closeTimer);
      }
      const cleaned = await cleanup;
      assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);

      const body = parseJsonObject(stdout);
      assert.equal(body.command, "cli run", stdout + stderr);
      if (body.ok === false) {
        const error = body.error as Record<string, unknown>;
        assert.equal(
          String(error.message).includes("Unexpected error"),
          false,
          `iteration ${iteration}: ${stdout}`,
        );
        assert.equal(typeof error.fix, "string", stdout);
      } else {
        assert.equal(body.ok, true, stdout + stderr);
      }

      const runDir = join(runsDir, iterationRunId);
      const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as {
        cleanedAt?: unknown;
        pids?: Array<{ role?: unknown }>;
      };
      assert.equal(
        typeof state.cleanedAt,
        "string",
        `iteration ${iteration}: ${JSON.stringify(state)}`,
      );
      const pids = state.pids ?? [];
      assert.equal(
        pids.some((entry) => entry.role === "command"),
        false,
        `iteration ${iteration}: ${JSON.stringify(state)}`,
      );
    }
  });
});
