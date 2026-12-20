import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./run-store.ts";

export interface Summary {
  runId: string;
  driver: "cli" | "omp";
  driverVersion: string;
  startedAt: string;
  endedAt: string | null;
  commands: { command: string[] | string; exitCode: number | null; timedOut: boolean }[];
  assertions: { name: string; passed: boolean; detail?: string }[];
  passed: boolean;
  ompVersion: string | null;
  model: string | null;
  spendUsd: number | null;
}

export function appendEvent(
  evidenceDir: string,
  event: { type: string; at: string } & Record<string, unknown>,
): void {
  appendFileSync(join(evidenceDir, "events.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
}

export function writeSummary(evidenceDir: string, summary: Summary): void {
  writeJsonAtomic(join(evidenceDir, "summary.json"), summary);
}
