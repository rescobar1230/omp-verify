import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  FAKE_OMP_BIN,
  killRecorded,
  launchFake,
  ompEnv,
  parseJsonObject,
  spawnCli,
} from "../helpers.ts";

function readEvents(eventsPath: string): Array<Record<string, unknown>> {
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function liveScenario(sessionFile = "session.jsonl"): Record<string, unknown> {
  return {
    version: "19.4.0",
    ready: {},
    responses: {
      negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
      set_subagent_subscription: { success: true, data: null },
      get_available_models: {
        success: true,
        data: {
          models: [
            {
              provider: "anthropic",
              id: "claude-haiku-4-9",
              name: "Claude Haiku 4.9",
              reasoning: true,
            },
          ],
        },
      },
      set_model: { success: true, data: {} },
      get_state: {
        success: true,
        data: {
          model: { provider: "anthropic", id: "claude-haiku-4-9" },
          thinkingLevel: "low",
          sessionFile,
        },
      },
    },
    onStdinClose: { exitCode: 0 },
  };
}

function writeDoctorSkill(
  dir: string,
  body = "---\nname: greet\ndescription: Greet\n---\n\n# Greet\n",
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body);
  return dir;
}

function skillScenario(
  commands: unknown[] | null,
  response: Record<string, unknown> = {},
): Record<string, unknown> {
  const scenario = liveScenario();
  const responses = scenario.responses as Record<string, unknown>;
  return {
    ...scenario,
    responses: {
      ...responses,
      get_available_commands: {
        success: true,
        data: commands === null ? {} : { commands },
        ...response,
      },
    },
  };
}

test("Story 15: doctor --help lists --run and --omp-bin", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["doctor", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help");
  const data = body.data as Record<string, unknown>;
  assert.equal(typeof data.usage, "string");
  assert.ok((data.usage as string).startsWith("omp-verify doctor"));
  const options = data.options as Array<Record<string, unknown>>;
  const names = options.map((option) => option.name);
  assert.ok(names.includes("--run"), `missing --run in ${JSON.stringify(names)}`);
  assert.ok(names.includes("--omp-bin"), `missing --omp-bin in ${JSON.stringify(names)}`);
  assert.deepEqual(data.subcommands, []);
  const summary = data.summary as string;
  assert.ok(
    summary.includes("{provider, id, thinkingLevel}"),
    `doctor --help summary must name model fields: ${summary}`,
  );
  const examples = data.examples as string[];
  assert.ok(examples.length >= 1);
  assert.ok(examples.every((example) => example.startsWith("omp-verify doctor")));
});

test("Story 2: doctor --run reports version, extension, live model and isolation read-only", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const extA = join(cwd, "ext-a");
  mkdirSync(extA, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: liveScenario(),
    args: ["--extension", "./ext-a"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const profileDir = launchData.profile as string;
  assert.equal(existsSync(profileDir), true);
  const statePath = join(runDir, "state.json");
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const stateBefore = readFileSync(statePath, "utf8");
  const eventsBefore = readEvents(eventsPath);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd: profileDir,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.command, "doctor");
  const data = body.data as Record<string, unknown>;
  assert.equal(data.runId, runId);
  assert.equal(data.ompVersion, "19.4.0");
  assert.deepEqual(data.extensions, [
    { path: realpathSync(extA), source: "option", loaded: true },
  ]);
  assert.deepEqual(data.model, {
    provider: "anthropic",
    id: "claude-haiku-4-9",
    thinkingLevel: "low",
  });
  assert.deepEqual(data.isolation, {
    profile: profileDir,
    profileName: `omp-verify-${runId}`,
    scratchDir: launchData.scratchDir,
    evidenceDir: launchData.evidenceDir,
    socket: launchData.socket,
    tmuxSocket: null,
  });
  assert.deepEqual(data.host, { alive: true });
  assert.deepEqual(data.omp, { alive: true });
  const checks = data.checks as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(checks));
  for (const name of ["host", "omp"]) {
    const check = checks.find((entry) => entry.name === name);
    assert.ok(check, `missing check ${name}`);
    assert.equal(check.ok, true);
  }

  assert.equal(readFileSync(statePath, "utf8"), stateBefore);
  const eventsAfter = readEvents(eventsPath);
  assert.equal(eventsAfter.length, eventsBefore.length + 2);
  const added = eventsAfter.slice(eventsBefore.length);
  assert.deepEqual(
    added.map((event) => event.type),
    ["rpc_in", "rpc_out"],
  );
  const command = added[0]?.command as Record<string, unknown>;
  assert.equal(command.type, "get_state");
  const frame = added[1]?.frame as Record<string, unknown>;
  assert.equal(frame.type, "response");
  assert.equal(frame.command, "get_state");
  assert.equal(frame.success, true);
});

test("Story 2: doctor --run fails naming an extension that did not load", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const extA = join(cwd, "ext-a");
  mkdirSync(extA, { recursive: true });
  const entryA = join(extA, "index.ts");
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--extension", "./ext-a"],
    scenario: {
      version: "19.4.0",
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
          ],
        },
        set_subagent_subscription: { success: true, data: null },
        get_available_models: {
          success: true,
          data: {
            models: [{ provider: "anthropic", id: "claude-haiku-4-9" }],
          },
        },
        set_model: { success: true, data: {} },
        get_state: {
          success: true,
          data: {
            model: { provider: "anthropic", id: "claude-haiku-4-9" },
            thinkingLevel: "high",
          },
        },
      },
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const extPath = realpathSync(extA);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const message = error.message as string;
  assert.ok(message.includes("extension"), message);
  assert.ok(message.includes(extPath), message);
  const context = error.context as Record<string, unknown>;
  const checks = context.checks as Array<Record<string, unknown>>;
  const extensionCheck = checks.find((check) => check.name === `extension ${extPath}`);
  assert.ok(extensionCheck, `missing extension check in ${JSON.stringify(checks)}`);
  assert.equal(extensionCheck.ok, false);
  assert.equal(extensionCheck.required, true);
  assert.equal(extensionCheck.detail, "ext-a exploded");
});

test("Story 2: doctor --run with a gone host reports host.alive false and model from state.json", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: liveScenario(),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const data = error.context as Record<string, unknown>;
  assert.deepEqual(data.host, { alive: false });
  assert.deepEqual(data.omp, { alive: false });
  assert.deepEqual(data.model, {
    provider: "anthropic",
    id: "claude-haiku-4-9",
    thinkingLevel: "high",
  });
  const checks = data.checks as Array<Record<string, unknown>>;
  const hostCheck = checks.find((check) => check.name === "host");
  assert.ok(hostCheck);
  assert.equal(hostCheck.ok, false);
});

test("Story 2: doctor --run fails get_state check and falls back to state model when get_state errors", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: {
      version: "19.4.0",
      ready: {},
      responses: {
        negotiate_protocol: { success: true, data: { protocolVersion: 2 } },
        set_subagent_subscription: { success: true, data: null },
        get_available_models: {
          success: true,
          data: {
            models: [{ provider: "anthropic", id: "claude-haiku-4-9" }],
          },
        },
        set_model: { success: true, data: {} },
        get_state: { success: false, error: "boom" },
      },
      onStdinClose: { exitCode: 0 },
    },
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const message = error.message as string;
  assert.ok(message.includes("get_state"), message);
  const fix = `omp-verify omp stop --run ${runId}, then omp-verify omp launch`;
  assert.equal(error.fix, fix);
  const context = error.context as Record<string, unknown>;
  assert.deepEqual(context.model, {
    provider: "anthropic",
    id: "claude-haiku-4-9",
    thinkingLevel: "high",
  });
  const checks = context.checks as Array<Record<string, unknown>>;
  const getStateCheck = checks.find((check) => check.name === "get_state");
  assert.ok(getStateCheck, `missing get_state check in ${JSON.stringify(checks)}`);
  assert.equal(getStateCheck.ok, false);
  assert.equal(getStateCheck.required, true);
  assert.equal(getStateCheck.detail, "boom");
  assert.equal(getStateCheck.fix, fix);
});

test("Story 2: doctor checks omp, node and tmux prerequisites and exits 1 naming a missing omp binary", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const missing = join(dirname(testEnv.home), "missing-omp");

  const missingResult = await spawnCli(["doctor", "--omp-bin", missing], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(missingResult.code, 1, missingResult.stdout + missingResult.stderr);
  const missingBody = parseJsonObject(missingResult.stdout);
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.command, "doctor");
  const missingError = missingBody.error as Record<string, unknown>;
  assert.equal(missingError.code, "check_failed");
  assert.equal(missingError.message, "doctor: failed checks: omp");
  assert.equal(missingError.fix, "pass --omp-bin <path> or install omp");
  const missingContext = missingError.context as Record<string, unknown>;
  const missingChecks = missingContext.checks as Array<Record<string, unknown>>;
  assert.deepEqual(
    missingChecks.map((check) => check.name),
    ["omp", "node", "tmux"],
  );
  const missingOmp = missingChecks[0];
  assert.ok(missingOmp);
  assert.equal(missingOmp.ok, false);
  assert.equal(missingOmp.required, true);
  assert.equal(missingOmp.detail, `omp binary not found or not executable: ${missing}`);
  assert.equal(missingOmp.fix, "pass --omp-bin <path> or install omp");

  const fakeResult = await spawnCli(["doctor", "--omp-bin", FAKE_OMP_BIN], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(fakeResult.code, 0, fakeResult.stdout + fakeResult.stderr);
  const fakeBody = parseJsonObject(fakeResult.stdout);
  assert.equal(fakeBody.ok, true);
  assert.equal(fakeBody.command, "doctor");
  const fakeData = fakeBody.data as Record<string, unknown>;
  const fakeChecks = fakeData.checks as Array<Record<string, unknown>>;
  assert.deepEqual(
    fakeChecks.map((check) => check.name),
    ["omp", "node", "tmux"],
  );
  const fakeOmp = fakeChecks[0];
  assert.ok(fakeOmp);
  assert.equal(fakeOmp.ok, true);
  assert.equal(fakeOmp.required, true);
  assert.ok((fakeOmp.detail as string).includes(FAKE_OMP_BIN));
  assert.ok((fakeOmp.detail as string).includes("19.4.0"));
  const nodeCheck = fakeChecks[1];
  assert.ok(nodeCheck);
  assert.equal(nodeCheck.ok, true);
  assert.equal(nodeCheck.required, true);
  const tmuxCheck = fakeChecks[2];
  assert.ok(tmuxCheck);
  assert.equal(tmuxCheck.ok, true);
  assert.equal(tmuxCheck.required, false);
});

test("Story 2: doctor reports omp version probe timeout as detail timed out", async () => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const scenarioPath = join(dirname(testEnv.home), "slow-version.json");
  writeFileSync(
    scenarioPath,
    JSON.stringify({ version: "19.4.0", versionDelayMs: 12000 }),
  );

  const result = await spawnCli(["doctor", "--omp-bin", FAKE_OMP_BIN], {
    cwd,
    env: { ...testEnv.env, FAKE_OMP_SCENARIO: scenarioPath },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  assert.equal(error.message, "doctor: failed checks: omp");
  assert.equal(error.fix, "pass --omp-bin <path> or install omp");
  const context = error.context as Record<string, unknown>;
  const checks = context.checks as Array<Record<string, unknown>>;
  const ompCheck = checks.find((check) => check.name === "omp");
  assert.ok(ompCheck);
  assert.equal(ompCheck.ok, false);
  assert.equal(ompCheck.required, true);
  assert.equal(ompCheck.detail, "timed out");
  assert.equal(ompCheck.fix, "pass --omp-bin <path> or install omp");
});

test("Story 2: doctor --run fails when the profile dir mismatches or sessionFile lies outside it", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: liveScenario("/outside/session.jsonl"),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const otherProfilesDir = join(dirname(testEnv.home), "other-profiles");
  mkdirSync(otherProfilesDir, { recursive: true });

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd,
    env: { ...testEnv.env, OMP_VERIFY_PROFILES_DIR: otherProfilesDir },
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const message = error.message as string;
  assert.ok(message.includes("profile"), message);
  assert.ok(message.includes("sessionFile"), message);
  assert.equal(typeof error.fix, "string");
  assert.ok((error.fix as string).length > 0);
  const context = error.context as Record<string, unknown>;
  assert.equal(context.runId, runId);
  const checks = context.checks as Array<Record<string, unknown>>;
  for (const name of ["profile", "sessionFile"]) {
    const check = checks.find((entry) => entry.name === name);
    assert.ok(check, `missing check ${name}`);
    assert.equal(check.ok, false);
    assert.equal(check.required, true);
  }
});

test("Story 2: doctor --run sends get_available_commands and reports each skill discovered with a passing skills check", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = writeDoctorSkill(join(cwd, "skills", "greet"));
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "skills/greet"],
    scenario: skillScenario([{ name: "skill:greet", source: "skill" }]),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const runDir = launchData.runDir as string;
  const profileDir = launchData.profile as string;
  const eventsPath = join(runDir, "evidence", "events.jsonl");
  const eventsBefore = readEvents(eventsPath);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd: profileDir,
    env: testEnv.env,
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  const copiedTo = join(
    launchData.scratchDir as string,
    ".omp",
    "skills",
    "greet",
  );
  assert.deepEqual(data.skills, [
    {
      name: "greet",
      path: realpathSync(skillDir),
      copiedTo,
      discovered: true,
    },
  ]);
  const checks = data.checks as Array<Record<string, unknown>>;
  const skillsCheck = checks.find((entry) => entry.name === "skills");
  assert.ok(skillsCheck, `missing skills check in ${JSON.stringify(checks)}`);
  assert.equal(skillsCheck.ok, true);
  assert.equal(skillsCheck.required, true);
  const eventsAfter = readEvents(eventsPath);
  const added = eventsAfter.slice(eventsBefore.length);
  const rpcInTypes = added
    .filter((event) => event.type === "rpc_in")
    .map((event) => (event.command as Record<string, unknown>).type);
  assert.deepEqual(rpcInTypes, ["get_state", "get_available_commands"]);
});

test("Story 2: doctor --run fails the skills check naming an undiscovered skill, its copiedTo and the fix", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = writeDoctorSkill(join(cwd, "skills", "greet"));
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "skills/greet"],
    scenario: skillScenario([{ name: "skill:other", source: "skill" }]),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const profileDir = launchData.profile as string;
  const copiedTo = join(
    launchData.scratchDir as string,
    ".omp",
    "skills",
    "greet",
  );
  const skillPath = realpathSync(skillDir);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd: profileDir,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.command, "doctor");
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const data = error.context as Record<string, unknown>;
  assert.deepEqual(data.skills, [
    { name: "greet", path: skillPath, copiedTo, discovered: false },
  ]);
  const checks = data.checks as Array<Record<string, unknown>>;
  const skillsCheck = checks.find((entry) => entry.name === "skills");
  assert.ok(skillsCheck, `missing skills check in ${JSON.stringify(checks)}`);
  assert.equal(skillsCheck.ok, false);
  assert.equal(skillsCheck.required, true);
  const detail = skillsCheck.detail as string;
  assert.ok(detail.includes("greet"), detail);
  assert.ok(detail.includes(copiedTo), detail);
  const fix = `check the SKILL.md frontmatter name and description of ${skillPath}, then omp-verify omp stop --run ${runId} and omp-verify omp launch`;
  assert.equal(skillsCheck.fix, fix);
  assert.equal(error.fix, fix);
});

test("Story 2: doctor --run reports discovered null when get_available_commands fails or has no commands array", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = writeDoctorSkill(join(cwd, "skills", "greet"));
  const variants: Record<string, unknown>[] = [
    skillScenario(null),
    {
      ...liveScenario(),
      responses: {
        ...(liveScenario().responses as Record<string, unknown>),
        get_available_commands: { success: false, error: "boom" },
      },
    },
  ];
  for (const scenario of variants) {
    const launch = await launchFake({
      cwd,
      env: testEnv.env,
      args: ["--skill", "skills/greet"],
      scenario,
    });
    assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
    const launchData = launch.body.data as Record<string, unknown>;
    const runId = launchData.runId as string;
    const copiedTo = join(
      launchData.scratchDir as string,
      ".omp",
      "skills",
      "greet",
    );
    const result = await spawnCli(["doctor", "--run", runId], {
      cwd: launchData.profile as string,
      env: testEnv.env,
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const body = parseJsonObject(result.stdout);
    assert.equal(body.ok, false);
    const error = body.error as Record<string, unknown>;
    assert.equal(error.code, "check_failed");
    const data = error.context as Record<string, unknown>;
    assert.deepEqual(data.skills, [
      {
        name: "greet",
        path: realpathSync(skillDir),
        copiedTo,
        discovered: null,
      },
    ]);
    const checks = data.checks as Array<Record<string, unknown>>;
    const skillsCheck = checks.find((entry) => entry.name === "skills");
    assert.ok(skillsCheck, `missing skills check in ${JSON.stringify(checks)}`);
    assert.equal(skillsCheck.ok, false);
    assert.equal(skillsCheck.required, true);
    const detail = skillsCheck.detail as string;
    assert.ok(detail.includes("greet"), detail);
    assert.ok(detail.includes(copiedTo), detail);
  }
});

test("Story 2: doctor --run reports discovered null for skills when the host is not alive", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = writeDoctorSkill(join(cwd, "skills", "greet"));
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "skills/greet"],
    scenario: skillScenario([{ name: "skill:greet", source: "skill" }]),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const copiedTo = join(
    launchData.scratchDir as string,
    ".omp",
    "skills",
    "greet",
  );
  const stop = await spawnCli(["omp", "stop", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(stop.code, 0, stop.stdout + stop.stderr);

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd: launchData.profile as string,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const data = error.context as Record<string, unknown>;
  assert.deepEqual(data.skills, [
    {
      name: "greet",
      path: realpathSync(skillDir),
      copiedTo,
      discovered: null,
    },
  ]);
  const checks = data.checks as Array<Record<string, unknown>>;
  const skillsCheck = checks.find((entry) => entry.name === "skills");
  assert.ok(skillsCheck, `missing skills check in ${JSON.stringify(checks)}`);
  assert.equal(skillsCheck.ok, false);
  assert.equal(skillsCheck.required, true);
  const detail = skillsCheck.detail as string;
  assert.ok(detail.includes("greet"), detail);
  assert.ok(detail.includes(copiedTo), detail);
});

test("Story 2: doctor --run times out get_available_commands after 10 s and reports discovered null", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = writeDoctorSkill(join(cwd, "skills", "greet"));
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "skills/greet"],
    scenario: skillScenario([{ name: "skill:greet", source: "skill" }], {
      delayMs: 30000,
    }),
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const launchData = launch.body.data as Record<string, unknown>;
  const runId = launchData.runId as string;
  const skillPath = realpathSync(skillDir);
  const copiedTo = join(
    launchData.scratchDir as string,
    ".omp",
    "skills",
    "greet",
  );

  const result = await spawnCli(["doctor", "--run", runId], {
    cwd: launchData.profile as string,
    env: testEnv.env,
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, false);
  const error = body.error as Record<string, unknown>;
  assert.equal(error.code, "check_failed");
  const data = error.context as Record<string, unknown>;
  assert.deepEqual(data.skills, [
    {
      name: "greet",
      path: skillPath,
      copiedTo,
      discovered: null,
    },
  ]);
  const checks = data.checks as Array<Record<string, unknown>>;
  const skillsCheck = checks.find((entry) => entry.name === "skills");
  assert.ok(skillsCheck, `missing skills check in ${JSON.stringify(checks)}`);
  assert.equal(skillsCheck.ok, false);
  assert.equal(skillsCheck.required, true);
  assert.equal(skillsCheck.detail, "get_available_commands timed out");
  assert.equal(
    skillsCheck.fix,
    `check the SKILL.md frontmatter name and description of ${skillPath}, then omp-verify omp stop --run ${runId} and omp-verify omp launch`,
  );
});
