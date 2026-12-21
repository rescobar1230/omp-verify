import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertSkillCommandsResolve } from "../skill-commands.ts";

const SKILL_PATH = fileURLToPath(
  new URL("../../skills/maintain-verify/SKILL.md", import.meta.url),
);

test("Story 19-22: every omp-verify command in the maintain-verify skill resolves through --help and names only options that help lists", async () => {
  await assertSkillCommandsResolve(SKILL_PATH, [
    "map check",
    "maintain run",
    "maintain mark",
    "maintain outcome",
    "doctor",
    "detect",
  ]);
});
