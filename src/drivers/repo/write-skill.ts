import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../../core/run-store.ts";
import type { InitPlan } from "../../core/skill-template.ts";

export function applyInitPlan(repoRoot: string, plan: InitPlan): void {
  const configPath = `${plan.skillDir}/config.json`;
  for (const file of plan.files) {
    const abs = join(repoRoot, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    if (file.path === configPath) {
      writeJsonAtomic(abs, plan.config);
    } else {
      writeFileSync(abs, file.text, "utf8");
    }
  }
}
