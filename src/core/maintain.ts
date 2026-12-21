import type { RepoConfig } from "./config.ts";
import type { FeatureFile } from "./feature-map.ts";
import { planProof, type PlannedPhase, type ProofPhase } from "./proof.ts";
import { newRunId } from "./run-id.ts";
import { isValidRunId } from "./run-store.ts";

export type DoctorWhen = "before-first-drive" | "after-failed-drive";

export interface DoctorResult {
  at: string;
  when: DoctorWhen;
  ok: boolean;
  detail: string;
  runId: string | null;
}

export interface DriveRecord {
  feature: string;
  at: string;
  ok: boolean;
  failedPhase: ProofPhase | null;
  failedStep: { n: number; action: string; command: string[]; error: string } | null;
  doctor: DoctorResult[];
  runIds: string[];
  evidenceDirs: string[];
  featureSha256: string;
  configSha256: string;
}

export interface MaintainReport {
  passId: string;
  createdAt: string;
  driverVersion: string;
  repoRoot: string;
  configPath: string;
  mapDir: string;
  base: { head: string; skillFiles: Record<string, string> };
  features: string[];
  drives: DriveRecord[];
  doctorFailures: number;
  marks: Mark[];
}

export type Mark =
  | { feature: string; at: string; kind: "drift"; note: string; driveAt: string | null }
  | { feature: string; at: string; kind: "regression"; note: string; driveAt: string }
  | {
      feature: string;
      at: string;
      kind: "unreachable";
      prerequisite: string;
      route: UnreachableRoute;
      driveAt: string;
    };

export interface UnreachableRoute {
  phase: ProofPhase;
  step: number | null;
  command: string[];
  error: string;
}

export function newPassId(now: Date, randomHex: () => string): string {
  return `mv-${newRunId(now, randomHex).slice(3)}`;
}

export function isValidPassId(passId: string): boolean {
  return passId.startsWith("mv-") && isValidRunId(passId.slice(3));
}

export function planMaintain(input: {
  config: RepoConfig;
  features: FeatureFile[];
  selected: string[] | null;
  ompBin: string | null;
  valueOptions: ReadonlySet<string>;
}): Array<{ feature: string; phases: PlannedPhase[] }> {
  const planned = input.features.map((feature) => ({
    feature: feature.id,
    phases: planProof({
      config: input.config,
      feature,
      ompBin: input.ompBin,
      valueOptions: input.valueOptions,
    }),
  }));
  if (input.selected === null) {
    return planned;
  }
  const selected = new Set(input.selected);
  return planned.filter((entry) => selected.has(entry.feature));
}

export function phasesAfterFailedDrive(
  planned: PlannedPhase[],
  failedPhase: ProofPhase,
): PlannedPhase[] {
  if (failedPhase !== "drive") {
    return [];
  }
  return planned.filter((phase) => phase.phase === "doctor");
}
