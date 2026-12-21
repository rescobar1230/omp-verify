import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  killRecorded,
  launchFake,
  makeTempGitRepo,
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

function readEventsFile(eventsPath: string): Array<Record<string, unknown>> {
  if (!existsSync(eventsPath)) {
    return [];
  }
  return readFileSync(eventsPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function snapshotTree(root: string): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const entry: Record<string, unknown> = {
        path: relative(root, path),
        mtimeMs: stat.mtimeMs,
      };
      if (stat.isSymbolicLink()) {
        entry.type = "symlink";
        entry.target = readlinkSync(path);
      } else if (stat.isDirectory()) {
        entry.type = "dir";
        walk(path);
      } else {
        entry.type = "file";
      }
      entries.push(entry);
    }
  };
  walk(root);
  return entries.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

function writeSkill(dir: string, body = "---\nname: greet\ndescription: Greet\n---\n\n# Greet\n"): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), body);
  return dir;
}

test("Story 17: omp launch copies config launch.skills into scratch .omp/skills/<name>/ and reports data.skills without changing ompArgs", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const cwd = join(repo, "work");
  mkdirSync(cwd, { recursive: true });
  const skillMd = "---\nname: greet\ndescription: Greet\n---\n\n# Greet\n";
  const skillDir = writeSkill(join(repo, "skills", "greet"), skillMd);
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/greet"] },
  });

  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, true);
  assert.equal(launch.body.command, "omp launch");

  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const scratchDir = data.scratchDir as string;
  const copiedTo = join(scratchDir, ".omp", "skills", "greet");
  assert.deepEqual(data.skills, [
    {
      path: realpathSync(skillDir),
      source: "config",
      name: "greet",
      copiedTo,
    },
  ]);
  assert.equal(readFileSync(join(copiedTo, "SKILL.md"), "utf8"), skillMd);
  assert.deepEqual(data.ompArgs, [
    "--mode",
    "rpc",
    "--no-ui",
    "--profile",
    `omp-verify-${runId}`,
    "--no-extensions",
    "--no-rules",
    "--no-context-files",
    "--config",
    join(dirname(scratchDir), "omp-isolation.yml"),
    "--cwd",
    scratchDir,
    "--max-cost",
    "0.5",
    "--max-time",
    "600",
  ]);
});

test("Story 17: omp launch --skill is repeatable and resolves each path against cwd in argv order", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const alpha = writeSkill(join(cwd, "skills", "alpha"), "---\nname: alpha\n---\n");
  const beta = writeSkill(join(cwd, "skills", "beta"), "---\nname: beta\n---\n");

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "skills/alpha", "--skill", "./skills/beta"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const scratchDir = data.scratchDir as string;
  assert.deepEqual(data.skills, [
    {
      path: realpathSync(alpha),
      source: "option",
      name: "alpha",
      copiedTo: join(scratchDir, ".omp", "skills", "alpha"),
    },
    {
      path: realpathSync(beta),
      source: "option",
      name: "beta",
      copiedTo: join(scratchDir, ".omp", "skills", "beta"),
    },
  ]);
  assert.ok(existsSync(join(scratchDir, ".omp", "skills", "alpha", "SKILL.md")));
  assert.ok(existsSync(join(scratchDir, ".omp", "skills", "beta", "SKILL.md")));
});

test("Story 17: --skill on a directory without SKILL.md exits 2 naming path and --skill, and config entries name the config", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const base = dirname(testEnv.home);
  const cwd = join(base, "caller");
  const notSkill = join(cwd, "not-a-skill");
  mkdirSync(notSkill, { recursive: true });

  const optionLaunch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "./not-a-skill"],
  });
  assert.equal(optionLaunch.result.code, 2, optionLaunch.result.stdout + optionLaunch.result.stderr);
  assert.equal(optionLaunch.body.ok, false);
  assert.equal(optionLaunch.body.command, "omp launch");
  const optionError = optionLaunch.body.error as Record<string, unknown>;
  assert.equal(optionError.code, "precondition");
  const optionMessage = optionError.message as string;
  assert.ok(optionMessage.includes("./not-a-skill"), optionMessage);
  assert.ok(optionMessage.includes(notSkill), optionMessage);
  assert.ok(optionMessage.includes("--skill"), optionMessage);
  assert.equal(
    optionError.fix,
    "pass a directory holding SKILL.md to --skill, or edit launch.skills in .omp/skills/verify/config.json",
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(optionLaunch.records, []);

  const repo = makeTempGitRepo(join(base, "repo"));
  mkdirSync(join(repo, "skills", "no-skill"), { recursive: true });
  const configPath = writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/no-skill"] },
  });
  const configLaunch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(configLaunch.result.code, 2, configLaunch.result.stdout + configLaunch.result.stderr);
  const configError = configLaunch.body.error as Record<string, unknown>;
  assert.equal(configError.code, "precondition");
  const configMessage = configError.message as string;
  assert.ok(configMessage.includes("skills/no-skill"), configMessage);
  assert.ok(configMessage.includes(join(repo, "skills", "no-skill")), configMessage);
  assert.ok(configMessage.includes(configPath), configMessage);
  assert.equal(
    configError.fix,
    `pass a directory holding SKILL.md to --skill, or edit launch.skills in ${configPath}`,
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(configLaunch.records, []);
});

test("Story 17: omp launch --help lists --skill with the exact description", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const result = await spawnCli(["omp", "launch", "--help"], { cwd, env: testEnv.env });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseJsonObject(result.stdout);
  assert.equal(body.ok, true);
  const data = body.data as Record<string, unknown>;
  const options = data.options as Array<Record<string, unknown>>;
  const skillOption = options.find((option) => option.name === "--skill");
  assert.ok(skillOption, `missing --skill in ${JSON.stringify(options)}`);
  assert.equal(skillOption.type, "string[]");
  assert.deepEqual(skillOption.default, []);
  assert.equal(
    skillOption.description,
    "Skill directory under test to copy into the scratch project's .omp/skills/ (repeatable)",
  );
});

test("Story 17: omp launch exits 2 precondition when two skills share a name, naming both paths", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const first = writeSkill(join(repo, "skills", "one", "greet"), "---\nname: greet\n---\n");
  const second = writeSkill(join(repo, "skills", "two", "greet"), "---\nname: greet\n---\n");
  const configPath = writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/one/greet", "skills/two/greet"] },
  });

  const launch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const message = error.message as string;
  assert.ok(message.includes("greet"), message);
  assert.ok(message.includes(realpathSync(first)), message);
  assert.ok(message.includes(realpathSync(second)), message);
  assert.equal(
    error.fix,
    `pass a directory holding SKILL.md to --skill, or edit launch.skills in ${configPath}`,
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(launch.records, []);
});

test("Story 17: omp launch rejects a skill name not matching [a-z0-9][a-z0-9-]*, naming SKILL.md and the name", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const badFront = writeSkill(
    join(repo, "skills", "bad-front"),
    "---\nname: Bad_Name\n---\n",
  );
  const badDir = join(repo, "skills", "Bad_Dir");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, "SKILL.md"), "# No frontmatter\n");
  const configPath = writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/bad-front"] },
  });

  const frontLaunch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(frontLaunch.result.code, 2, frontLaunch.result.stdout + frontLaunch.result.stderr);
  const frontError = frontLaunch.body.error as Record<string, unknown>;
  assert.equal(frontError.code, "precondition");
  const frontMessage = frontError.message as string;
  assert.ok(frontMessage.includes(join(realpathSync(badFront), "SKILL.md")), frontMessage);
  assert.ok(frontMessage.includes("Bad_Name"), frontMessage);
  assert.equal(
    frontError.fix,
    `pass a directory holding SKILL.md to --skill, or edit launch.skills in ${configPath}`,
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);

  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/Bad_Dir"] },
  });
  const dirLaunch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(dirLaunch.result.code, 2, dirLaunch.result.stdout + dirLaunch.result.stderr);
  const dirError = dirLaunch.body.error as Record<string, unknown>;
  assert.equal(dirError.code, "precondition");
  const dirMessage = dirError.message as string;
  assert.ok(dirMessage.includes(join(realpathSync(badDir), "SKILL.md")), dirMessage);
  assert.ok(dirMessage.includes("Bad_Dir"), dirMessage);
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
});

test("Story 17: skill name comes from SKILL.md frontmatter name with quotes stripped, else the directory base name", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  writeSkill(
    join(repo, "skills", "front"),
    '---\nname: "quoted-name"\ndescription: Q\n---\n',
  );
  const plainDir = join(repo, "skills", "plain");
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, "SKILL.md"), "# Plain\n");
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/front", "skills/plain"] },
  });

  const launch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const scratchDir = data.scratchDir as string;
  assert.deepEqual(data.skills, [
    {
      path: realpathSync(join(repo, "skills", "front")),
      source: "config",
      name: "quoted-name",
      copiedTo: join(scratchDir, ".omp", "skills", "quoted-name"),
    },
    {
      path: realpathSync(plainDir),
      source: "config",
      name: "plain",
      copiedTo: join(scratchDir, ".omp", "skills", "plain"),
    },
  ]);
});

test("Story 17: omp launch deduplicates config and --skill by real path, keeping config order then argv order with source option", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const cwd = join(repo, "work");
  mkdirSync(cwd, { recursive: true });
  const greet = writeSkill(join(repo, "skills", "greet"), "---\nname: greet\n---\n");
  const alpha = writeSkill(join(repo, "skills", "alpha"), "---\nname: alpha\n---\n");
  const beta = writeSkill(join(repo, "skills", "beta"), "---\nname: beta\n---\n");
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/greet", "skills/alpha"] },
  });

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "../skills/beta", "--skill", "../skills/greet"],
  });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const scratchDir = data.scratchDir as string;
  assert.deepEqual(data.skills, [
    {
      path: realpathSync(greet),
      source: "option",
      name: "greet",
      copiedTo: join(scratchDir, ".omp", "skills", "greet"),
    },
    {
      path: realpathSync(alpha),
      source: "config",
      name: "alpha",
      copiedTo: join(scratchDir, ".omp", "skills", "alpha"),
    },
    {
      path: realpathSync(beta),
      source: "option",
      name: "beta",
      copiedTo: join(scratchDir, ".omp", "skills", "beta"),
    },
  ]);
});

test("Story 17: omp launch copies skills skipping .git and node_modules at any depth and keeps symlinks as links without touching source", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const skillDir = writeSkill(
    join(repo, "skills", "rich"),
    "---\nname: rich\n---\n",
  );
  mkdirSync(join(skillDir, "nested"), { recursive: true });
  writeFileSync(join(skillDir, "nested", "keep.txt"), "keep\n");
  mkdirSync(join(skillDir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(skillDir, "node_modules", "pkg", "index.js"), "x\n");
  mkdirSync(join(skillDir, "nested", "node_modules"), { recursive: true });
  writeFileSync(join(skillDir, "nested", "node_modules", "drop.js"), "x\n");
  mkdirSync(join(skillDir, ".git"), { recursive: true });
  writeFileSync(join(skillDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(skillDir, "nested", ".git"), { recursive: true });
  writeFileSync(join(skillDir, "nested", ".git", "config"), "[core]\n");
  symlinkSync("nested/keep.txt", join(skillDir, "link.txt"));
  symlinkSync("nested", join(skillDir, "dir-link"));
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/rich"] },
  });
  const sourceBefore = snapshotTree(skillDir);

  const launch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const copiedTo = join(data.scratchDir as string, ".omp", "skills", "rich");
  assert.ok(existsSync(join(copiedTo, "SKILL.md")));
  assert.ok(existsSync(join(copiedTo, "nested", "keep.txt")));
  assert.equal(readFileSync(join(copiedTo, "nested", "keep.txt"), "utf8"), "keep\n");
  assert.equal(existsSync(join(copiedTo, "node_modules")), false);
  assert.equal(existsSync(join(copiedTo, "nested", "node_modules")), false);
  assert.equal(existsSync(join(copiedTo, ".git")), false);
  assert.equal(existsSync(join(copiedTo, "nested", ".git")), false);
  const linkStat = lstatSync(join(copiedTo, "link.txt"));
  assert.equal(linkStat.isSymbolicLink(), true);
  assert.equal(readlinkSync(join(copiedTo, "link.txt")), "nested/keep.txt");
  const dirLinkStat = lstatSync(join(copiedTo, "dir-link"));
  assert.equal(dirLinkStat.isSymbolicLink(), true);
  assert.equal(readlinkSync(join(copiedTo, "dir-link")), "nested");
  assert.deepEqual(snapshotTree(skillDir), sourceBefore);
});

test("Story 17: omp launch records skills in state.json omp.skills and one skills event in events.jsonl on every launch", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const base = dirname(testEnv.home);
  const repo = makeTempGitRepo(join(base, "repo"));
  writeSkill(join(repo, "skills", "greet"), "---\nname: greet\n---\n");
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/greet"] },
  });

  const withSkill = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(withSkill.result.code, 0, withSkill.result.stdout + withSkill.result.stderr);
  const data = withSkill.body.data as Record<string, unknown>;
  const runDir = data.runDir as string;
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const ompState = state.omp as Record<string, unknown>;
  assert.deepEqual(ompState.skills, data.skills);
  assert.equal((data.skills as Array<Record<string, unknown>>).length, 1);
  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  const skillsEvents = events.filter((event) => event.type === "skills");
  assert.equal(skillsEvents.length, 1, JSON.stringify(events));
  assert.deepEqual(skillsEvents[0]?.skills, data.skills);

  const plainCwd = join(base, "caller");
  mkdirSync(plainCwd, { recursive: true });
  const noSkill = await launchFake({ cwd: plainCwd, env: testEnv.env });
  assert.equal(noSkill.result.code, 0, noSkill.result.stdout + noSkill.result.stderr);
  const plainData = noSkill.body.data as Record<string, unknown>;
  assert.deepEqual(plainData.skills, []);
  const plainRunDir = plainData.runDir as string;
  const plainState = JSON.parse(
    readFileSync(join(plainRunDir, "state.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual((plainState.omp as Record<string, unknown>).skills, []);
  const plainEvents = readEventsFile(join(plainRunDir, "evidence", "events.jsonl"));
  const plainSkillsEvents = plainEvents.filter((event) => event.type === "skills");
  assert.equal(plainSkillsEvents.length, 1, JSON.stringify(plainEvents));
  assert.deepEqual(plainSkillsEvents[0]?.skills, []);
});

test("Story 17: omp launch --lane tmux copies skills and reports the same data.skills, state and event", async (t) => {
  const testEnv = ompEnv();
  const cwd = join(dirname(testEnv.home), "caller");
  mkdirSync(cwd, { recursive: true });
  const skillDir = writeSkill(
    join(cwd, "skills", "tui-skill"),
    "---\nname: tui-skill\n---\n",
  );
  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    scenario: TUI_SCENARIO_PATH,
    args: ["--lane", "tmux", "--cols", "80", "--rows", "24", "--skill", "skills/tui-skill"],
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
  const launchData = launch.body.data as Record<string, unknown>;
  const id = launchData.runId as string;
  const scratchDir = launchData.scratchDir as string;
  const copiedTo = join(scratchDir, ".omp", "skills", "tui-skill");
  assert.deepEqual(launchData.skills, [
    {
      path: realpathSync(skillDir),
      source: "option",
      name: "tui-skill",
      copiedTo,
    },
  ]);
  assert.ok(existsSync(join(copiedTo, "SKILL.md")));
  assert.deepEqual(launchData.ompArgs, [
    "--profile",
    `omp-verify-${id}`,
    "--no-extensions",
    "--no-rules",
    "--no-context-files",
    "--config",
    join(dirname(scratchDir), "omp-isolation.yml"),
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
  const runDir = join(testEnv.home, "runs", id);
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual((state.omp as Record<string, unknown>).skills, launchData.skills);
  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  const skillsEvents = events.filter((event) => event.type === "skills");
  assert.equal(skillsEvents.length, 1, JSON.stringify(events));
  assert.deepEqual(skillsEvents[0]?.skills, launchData.skills);
});

test("Story 17: omp launch --lane tmux reports empty skills when none are given", async (t) => {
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
  assert.deepEqual(launchData.skills, []);
  const runDir = join(testEnv.home, "runs", launchData.runId as string);
  const state = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual((state.omp as Record<string, unknown>).skills, []);
  const events = readEventsFile(join(runDir, "evidence", "events.jsonl"));
  const skillsEvents = events.filter((event) => event.type === "skills");
  assert.equal(skillsEvents.length, 1, JSON.stringify(events));
  assert.deepEqual(skillsEvents[0]?.skills, []);
});

test("Story 17: --skill rejects a directory whose SKILL.md is not a regular file", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const cwd = join(dirname(testEnv.home), "caller");
  const skillDir = join(cwd, "dir-skill");
  mkdirSync(join(skillDir, "SKILL.md"), { recursive: true });

  const launch = await launchFake({
    cwd,
    env: testEnv.env,
    args: ["--skill", "./dir-skill"],
  });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const message = error.message as string;
  assert.ok(message.includes("./dir-skill"), message);
  assert.ok(message.includes(skillDir), message);
  assert.ok(message.includes("--skill"), message);
  assert.equal(
    error.fix,
    "pass a directory holding SKILL.md to --skill, or edit launch.skills in .omp/skills/verify/config.json",
  );
  assert.equal(existsSync(join(testEnv.home, "runs")), false);
  assert.deepEqual(launch.records, []);
});

test("Story 17: skill copy failure exits 2 precondition with a runnable cleanup fix and leaves source unchanged", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root ignores mode 000");
    return;
  }
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const skillDir = writeSkill(join(repo, "skills", "greet"), "---\nname: greet\n---\n");
  const secret = join(skillDir, "secret.txt");
  writeFileSync(secret, "unreadable\n");
  chmodSync(secret, 0o000);
  t.after(() => chmodSync(secret, 0o644));
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/greet"] },
  });
  const sourceBefore = snapshotTree(skillDir);

  const launch = await launchFake({ cwd: repo, env: testEnv.env });
  assert.equal(launch.result.code, 2, launch.result.stdout + launch.result.stderr);
  assert.equal(launch.body.ok, false);
  const error = launch.body.error as Record<string, unknown>;
  assert.equal(error.code, "precondition");
  const runsDir = join(testEnv.home, "runs");
  const runIds = readdirSync(runsDir);
  assert.equal(runIds.length, 1, JSON.stringify(runIds));
  const runId = runIds[0] as string;
  assert.equal(error.fix, `omp-verify cleanup --run ${runId}`);
  assert.deepEqual(snapshotTree(skillDir), sourceBefore);

  const cleanup = await spawnCli(["cleanup", "--run", runId], {
    cwd: repo,
    env: testEnv.env,
  });
  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  assert.equal(existsSync(join(runsDir, runId, "scratch")), false);
  assert.deepEqual(snapshotTree(skillDir), sourceBefore);
});

test("Story 17: cleanup --run removes skill copies and leaves the source tree listing and mtimes unchanged", async (t) => {
  const testEnv = ompEnv();
  t.after(() => killRecorded(testEnv.home));
  const repo = makeTempGitRepo(join(dirname(testEnv.home), "repo"));
  const cwd = repo;
  const skillDir = writeSkill(join(repo, "skills", "greet"));
  mkdirSync(join(skillDir, "docs"), { recursive: true });
  writeFileSync(join(skillDir, "docs", "guide.md"), "guide\n");
  writeConfig(repo, {
    driver: { name: "omp-verify", version: "0.1.0" },
    launch: { skills: ["skills/greet"] },
  });
  const sourceBefore = snapshotTree(skillDir);

  const launch = await launchFake({ cwd, env: testEnv.env });
  assert.equal(launch.result.code, 0, launch.result.stdout + launch.result.stderr);
  const data = launch.body.data as Record<string, unknown>;
  const runId = data.runId as string;
  const copiedTo = join(data.scratchDir as string, ".omp", "skills", "greet");
  assert.ok(existsSync(join(copiedTo, "SKILL.md")), "skill must be copied before launch returns");
  assert.deepEqual(snapshotTree(skillDir), sourceBefore);

  const cleanup = await spawnCli(["cleanup", "--run", runId], {
    cwd,
    env: testEnv.env,
  });
  assert.equal(cleanup.code, 0, cleanup.stdout + cleanup.stderr);
  assert.equal(existsSync(copiedTo), false, "skill copy must be removed with scratch");
  assert.equal(existsSync(data.scratchDir as string), false);
  assert.deepEqual(snapshotTree(skillDir), sourceBefore);
});
