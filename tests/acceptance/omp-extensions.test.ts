import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  FAKE_OMP_BIN,
  killRecorded,
  launchFake,
  makeTempGitRepo,
  ompEnv,
  spawnCli,
  parseJsonObject,
  writeConfig,
} from "../helpers.ts";

function readEvents(eventsPath: string): Array<Record<string, unknown>> {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("Story 7: omp launch passes config launch.extensions then --extension paths once as real paths and records extension status", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(testEnv.home, "..", "repo"));
  const cwd = join(repo, "work");
  mkdirSync(join(repo, "tools", "ext-b"), { recursive: true });
  mkdirSync(join(cwd, "ext-a"), { recursive: true });
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { extensions: ["tools/ext-b"] },
  });

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--extension", "./ext-a", "--extension", "../tools/ext-b"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.command, "omp launch");

  const extB = realpathSync(join(repo, "tools", "ext-b"));
  const extA = realpathSync(join(cwd, "ext-a"));
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const runDir = data.runDir as string;
  const ompArgs = data.ompArgs as string[];
  assert.deepEqual(ompArgs, [
    "--mode",
    "rpc",
    "--no-ui",
    "--profile",
    `omp-verify-${runId}`,
    "--no-extensions",
    "-e",
    extB,
    "-e",
    extA,
    "--no-rules",
    "--no-context-files",
    "--config",
    join(runDir, "omp-isolation.yml"),
    "--cwd",
    join(runDir, "scratch"),
    "--max-cost",
    "0.5",
    "--max-time",
    "600",
  ]);
  const rpcStart = launch.records.find(
    (record) =>
      record.event === "start" &&
      Array.isArray(record.argv) &&
      record.argv.includes("--mode"),
  );
  assert.ok(rpcStart, `no RPC start record in ${JSON.stringify(launch.records)}`);
  assert.deepEqual(rpcStart.argv, ompArgs);

  const expectedExtensions = [
    { path: extB, source: "config", loaded: true },
    { path: extA, source: "option", loaded: true },
  ];
  assert.deepEqual(data.extensions, expectedExtensions);
  assert.deepEqual(data.unexpected, []);

  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const ompState = state.omp as Record<string, unknown>;
  assert.deepEqual(ompState.extensions, expectedExtensions);

  const events = readEvents(join(runDir, "evidence", "events.jsonl"));
  const extensionEvent = events.find((event) => event.type === "extensions");
  assert.ok(extensionEvent, `missing extensions event: ${JSON.stringify(events)}`);
  assert.deepEqual(extensionEvent.extensions, expectedExtensions);
  assert.deepEqual(extensionEvent.unexpected, []);
});

test("Story 7: omp launch resolves a symlinked --extension path to its real path", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const dir = dirname(testEnv.home);
  const cwd = join(dir, "caller");
  const realExt = join(dir, "real-ext");
  mkdirSync(realExt, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  symlinkSync(realExt, join(cwd, "link-ext"));

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--extension", "./link-ext"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const ompArgs = data.ompArgs as string[];
  const extIndex = ompArgs.indexOf("-e");
  assert.ok(extIndex !== -1, `argv must carry -e: ${JSON.stringify(ompArgs)}`);
  assert.equal(ompArgs[extIndex + 1], realpathSync(realExt));
  assert.notEqual(ompArgs[extIndex + 1], join(cwd, "link-ext"));
  assert.deepEqual(data.extensions, [
    { path: realpathSync(realExt), source: "option", loaded: true },
  ]);
});

test("Story 14: missing --extension or launch.extensions path exits 2 precondition before anything starts", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const base = dirname(testEnv.home);
  const cwd = join(base, "caller");
  mkdirSync(cwd, { recursive: true });

  const optionLaunch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--extension", "./missing-ext"],
  });
  assert.equal(
    optionLaunch.result.code,
    2,
    optionLaunch.result.stdout + optionLaunch.result.stderr,
  );
  assert.equal(optionLaunch.body.ok, false);
  assert.equal(optionLaunch.body.command, "omp launch");
  const optionError = optionLaunch.body.error as Record<string, unknown>;
  assert.equal(optionError.code, "precondition");
  const optionMessage = optionError.message as string;
  assert.ok(optionMessage.includes("./missing-ext"), optionMessage);
  assert.ok(optionMessage.includes("--extension"), optionMessage);
  assert.equal(
    optionError.fix,
    "pass an existing extension directory or file to --extension, or edit launch.extensions in .omp/skills/verify/config.json",
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(optionLaunch.records, []);

  const repo = makeTempGitRepo(join(base, "repo"));
  const configPath = writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { extensions: ["tools/missing-b"] },
  });
  const configLaunch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(
    configLaunch.result.code,
    2,
    configLaunch.result.stdout + configLaunch.result.stderr,
  );
  assert.equal(configLaunch.body.ok, false);
  const configError = configLaunch.body.error as Record<string, unknown>;
  assert.equal(configError.code, "precondition");
  const configMessage = configError.message as string;
  assert.ok(configMessage.includes("tools/missing-b"), configMessage);
  assert.ok(configMessage.includes(configPath), configMessage);
  assert.equal(
    configError.fix,
    `pass an existing extension directory or file to --extension, or edit launch.extensions in ${configPath}`,
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(configLaunch.records, []);
});

test("Story 7: omp launch without extensions keeps --no-extensions and reports empty extensions", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });

  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const ompArgs = data.ompArgs as string[];
  assert.ok(ompArgs.includes("--no-extensions"));
  assert.equal(ompArgs.includes("-e"), false);
  assert.deepEqual(data.extensions, []);
  assert.deepEqual(data.unexpected, []);
  const runDir = data.runDir as string;
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual((state.omp as Record<string, unknown>).extensions, []);
});

test("Story 7: startup extension_error marks the matching extension loaded false, reports unexpected paths and ignores frames after negotiate", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(testEnv.home, "..", "repo"));
  const cwd = join(repo, "work");
  const extA = join(cwd, "ext-a");
  const extB = join(repo, "tools", "ext-b");
  mkdirSync(extA, { recursive: true });
  mkdirSync(extB, { recursive: true });
  const entryA = join(extA, "index.ts");
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { extensions: ["tools/ext-b"] },
  });
  const foreignPath = "/nonexistent/foreign-ext/index.ts";
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--extension", "./ext-a"],
    scenario: {
      ready: {},
      responses: {
        negotiate_protocol: {
          success: true,
          data: { protocolVersion: 2 },
          before: [
            {
              frame: {
                type: "extension_error",
                extensionPath: entryA,
                event: "startup",
                error: "ext-a exploded",
              },
            },
            {
              frame: {
                type: "extension_error",
                extensionPath: foreignPath,
                event: "startup",
                error: "foreign exploded",
              },
            },
          ],
          then: [
            {
              frame: {
                type: "extension_error",
                extensionPath: join(extB, "main.ts"),
                event: "handler",
                error: "late boom",
              },
            },
          ],
        },
        set_subagent_subscription: { success: true, data: null },
        get_available_models: {
          success: true,
          data: {
            models: [
              {
                provider: "anthropic",
                id: "claude-haiku-4-5",
                name: "Claude Haiku 4.5",
                reasoning: true,
              },
            ],
          },
        },
        set_model: { success: true, data: {} },
      },
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const expectedExtensions = [
    { path: realpathSync(extB), source: "config", loaded: true },
    {
      path: realpathSync(extA),
      source: "option",
      loaded: false,
      error: "ext-a exploded",
    },
  ];
  assert.deepEqual(data.extensions, expectedExtensions);
  assert.deepEqual(data.unexpected, [{ extensionPath: foreignPath, error: "foreign exploded" }]);

  const runDir = data.runDir as string;
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual((state.omp as Record<string, unknown>).extensions, expectedExtensions);
  const events = readEvents(join(runDir, "evidence", "events.jsonl"));
  const extensionEvent = events.find((event) => event.type === "extensions");
  assert.ok(extensionEvent, `missing extensions event: ${JSON.stringify(events)}`);
  assert.deepEqual(extensionEvent.extensions, expectedExtensions);
  assert.deepEqual(extensionEvent.unexpected, [
    { extensionPath: foreignPath, error: "foreign exploded" },
  ]);
});

test("Story 7: omp launch --help documents --extension as repeatable with a relative working-tree example", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "launch", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  const options = data.options as Array<Record<string, unknown>>;
  const extensionOption = options.find((option) => option.name === "--extension");
  assert.ok(extensionOption, `missing --extension in ${JSON.stringify(options)}`);
  assert.equal(extensionOption.type, "string[]");
  assert.deepEqual(extensionOption.default, []);
  const description = extensionOption.description as string;
  assert.ok(
    description.toLowerCase().includes("repeatable"),
    `description must call --extension repeatable: ${description}`,
  );
  const examples = data.examples as string[];
  assert.ok(
    examples.some((example) => /--extension\s+\.\//.test(example)),
    `examples need a relative working-tree path: ${JSON.stringify(examples)}`,
  );
});
