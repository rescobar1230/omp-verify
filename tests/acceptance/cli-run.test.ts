import assert from "node:assert/strict";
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
  baseEnv,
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
    const started = Date.now();
    const result = await spawnCli(
      ["cli", "run", "--timeout", "1", "--", "sleep", "30"],
      { cwd: caller, env: baseEnv(home) },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 15000, `timeout run took ${elapsed} ms`);
    assert.equal(result.code, 1, result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    assert.equal(typeof error.fix, "string");
    const data = error.context as unknown as RunData;
    assert.equal(data.timedOut, true);
    assert.match(data.runId, RUN_ID_PATTERN);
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
