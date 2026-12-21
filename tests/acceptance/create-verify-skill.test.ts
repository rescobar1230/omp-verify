import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertSkillCommandsResolve } from "../skill-commands.ts";

const SKILL_PATH = fileURLToPath(
  new URL("../../skills/create-verify/SKILL.md", import.meta.url),
);

test("Story 16: every omp-verify command in the create-verify skill resolves through --help and names only options that help lists", async () => {
  await assertSkillCommandsResolve(SKILL_PATH, [
    "doctor",
    "detect",
    "init",
    "map check",
    "proof run",
    "evidence",
  ]);
});
