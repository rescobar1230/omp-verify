import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunState } from "../../src/core/run-store.ts";
import {
  runChecks,
  type SkillDiscovery,
} from "../../src/drivers/omp/doctor-checks.ts";
import { withTempDir } from "../helpers.ts";

function makeState(profilesDir: string, scratchDir: string): RunState {
  return {
    runId: "ov-skill",
    kind: "omp",
    createdAt: "2026-01-01T00:00:00.000Z",
    scratchDir,
    evidenceDir: join(scratchDir, "..", "evidence"),
    pids: [],
    tmux: null,
    profile: join(profilesDir, "omp-verify-ov-skill"),
  };
}

function liveWithSkills(
  skills: { list: SkillDiscovery[]; detail: string | null } | null,
) {
  return {
    hostAlive: true,
    ompAlive: true,
    sessionFile: null,
    getState: { ok: true, detail: "model anthropic/claude-haiku" },
    skills,
  };
}

test("Story 2: runChecks adds no skills check when the run has no skills under test and passes the required skills check when every skill was discovered", async () => {
  await withTempDir((dir) => {
    const profilesDir = join(dir, "profiles");
    mkdirSync(join(profilesDir, "omp-verify-ov-skill"), { recursive: true });
    const state = makeState(profilesDir, join(dir, "scratch"));

    const noSkillsChecks = runChecks(state, liveWithSkills(null), profilesDir);
    assert.equal(
      noSkillsChecks.some((check) => check.name === "skills"),
      false,
      JSON.stringify(noSkillsChecks),
    );

    const list: SkillDiscovery[] = [
      {
        name: "greet",
        path: "/repo/skills/greet",
        copiedTo: join(dir, "scratch", ".omp", "skills", "greet"),
        discovered: true,
      },
    ];

    const checks = runChecks(
      state,
      liveWithSkills({ list, detail: null }),
      profilesDir,
    );

    const check = checks.find((entry) => entry.name === "skills");
    assert.ok(check, `missing skills check in ${JSON.stringify(checks)}`);
    assert.equal(check.ok, true);
    assert.equal(check.required, true);
  });
});

test("Story 2: runChecks fails the skills check naming each undiscovered skill, its copiedTo and the first fix", async () => {
  await withTempDir((dir) => {
    const profilesDir = join(dir, "profiles");
    mkdirSync(join(profilesDir, "omp-verify-ov-skill"), { recursive: true });
    const state = makeState(profilesDir, join(dir, "scratch"));
    const greetCopy = join(dir, "scratch", ".omp", "skills", "greet");
    const helperCopy = join(dir, "scratch", ".omp", "skills", "helper");
    const list: SkillDiscovery[] = [
      {
        name: "greet",
        path: "/repo/skills/greet",
        copiedTo: greetCopy,
        discovered: false,
      },
      {
        name: "helper",
        path: "/repo/skills/helper",
        copiedTo: helperCopy,
        discovered: null,
      },
    ];

    const checks = runChecks(
      state,
      liveWithSkills({ list, detail: null }),
      profilesDir,
    );

    const check = checks.find((entry) => entry.name === "skills");
    assert.ok(check, `missing skills check in ${JSON.stringify(checks)}`);
    assert.equal(check.ok, false);
    assert.equal(check.required, true);
    assert.ok(check.detail.includes("greet"), check.detail);
    assert.ok(check.detail.includes(greetCopy), check.detail);
    assert.ok(check.detail.includes("helper"), check.detail);
    assert.ok(check.detail.includes(helperCopy), check.detail);
    assert.equal(
      check.fix,
      "check the SKILL.md frontmatter name and description of /repo/skills/greet, then omp-verify omp stop --run ov-skill and omp-verify omp launch",
    );
  });
});

test("Story 2: runChecks uses the discovery failure detail on an undiscovered skills check", async () => {
  await withTempDir((dir) => {
    const profilesDir = join(dir, "profiles");
    mkdirSync(join(profilesDir, "omp-verify-ov-skill"), { recursive: true });
    const state = makeState(profilesDir, join(dir, "scratch"));
    const list: SkillDiscovery[] = [
      {
        name: "greet",
        path: "/repo/skills/greet",
        copiedTo: join(dir, "scratch", ".omp", "skills", "greet"),
        discovered: null,
      },
    ];

    const checks = runChecks(
      state,
      liveWithSkills({ list, detail: "get_available_commands timed out" }),
      profilesDir,
    );

    const check = checks.find((entry) => entry.name === "skills");
    assert.ok(check, `missing skills check in ${JSON.stringify(checks)}`);
    assert.equal(check.ok, false);
    assert.equal(check.required, true);
    assert.equal(check.detail, "get_available_commands timed out");
    assert.equal(
      check.fix,
      "check the SKILL.md frontmatter name and description of /repo/skills/greet, then omp-verify omp stop --run ov-skill and omp-verify omp launch",
    );
  });
});
