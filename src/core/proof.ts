import type { RepoConfig, Proven } from "./config.ts";
import { VerifyError } from "./errors.ts";
import type { FeatureFile } from "./feature-map.ts";
import { skillCommands } from "./skill-template.ts";

export type ProofPhase = "launch" | "doctor" | "drive" | "stop" | "cleanup" | "evidence";

export interface PlannedPhase {
  phase: ProofPhase;
  argv: string[];
  label: string;
  runScoped: boolean;
}

function needsRunId(argv: string[]): boolean {
  return argv.some((arg) => arg.includes("<run-id>"));
}

// Mirrors parseArgs in src/cli/main.ts: `--` ends options and the rest are positional.
function positionalCommand(argv: string[], valueOptions: ReadonlySet<string>): string[] {
  const args = argv.slice(1);
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    if (equalsIndex === -1 && valueOptions.has(name)) {
      index += 1;
    }
  }
  return positionals;
}

function isLifecycleStep(argv: string[], valueOptions: ReadonlySet<string>): boolean {
  const path = positionalCommand(argv, valueOptions);
  return (
    path[0] === "cleanup" ||
    path[0] === "proof" ||
    (path[0] === "omp" && (path[1] === "launch" || path[1] === "stop"))
  );
}

export function planProof(input: {
  config: RepoConfig;
  feature: FeatureFile;
  ompBin: string | null;
  valueOptions: ReadonlySet<string>;
}): PlannedPhase[] {
  const surface = input.config.surface;
  if (surface === undefined) {
    throw new VerifyError(
      "precondition",
      "Repo config is missing surface",
      "set surface in config.json or rerun omp-verify init --force",
    );
  }
  const commands = skillCommands(input.config);
  for (const step of input.feature.steps) {
    if (isLifecycleStep(step.argv, input.valueOptions)) {
      throw new VerifyError(
        "precondition",
        `Lifecycle step ${input.feature.file}:${step.line} is not allowed in the proof-driven feature`,
        "remove the lifecycle step; proof run launches, stops and cleans up itself",
      );
    }
  }
  const addOmpBin = (argv: string[], forward: boolean): string[] =>
    forward && input.ompBin !== null ? [...argv, "--omp-bin", input.ompBin] : [...argv];
  const planned = (phase: ProofPhase, argv: string[], label?: string): PlannedPhase => ({
    phase,
    argv,
    label: label ?? argv.join(" "),
    runScoped: needsRunId(argv),
  });

  switch (surface) {
    case "omp-extension":
    case "omp-skill": {
      const phases: PlannedPhase[] = [];
      for (const launch of commands.launch) {
        phases.push(planned("launch", addOmpBin(launch, true)));
      }
      for (const doctor of commands.doctor) {
        phases.push(planned("doctor", addOmpBin(doctor, true)));
      }
      for (const step of input.feature.steps) {
        phases.push(
          planned("drive", [...step.argv], `Step ${step.n}: ${step.action}`),
        );
      }
      for (const stop of commands.stop) {
        phases.push(planned("stop", [...stop]));
      }
      for (const cleanup of commands.cleanup) {
        phases.push(planned("cleanup", [...cleanup]));
      }
      for (const evidence of commands.evidence) {
        phases.push(planned("evidence", [...evidence]));
      }
      return phases;
    }
    case "node-cli":
    case "python-cli": {
      const phases: PlannedPhase[] = [];
      for (const doctor of commands.doctor) {
        phases.push(planned("doctor", [...doctor]));
      }
      for (const step of input.feature.steps) {
        phases.push(
          planned("drive", [...step.argv], `Step ${step.n}: ${step.action}`),
        );
      }
      for (const cleanup of commands.cleanup) {
        phases.push(planned("cleanup", [...cleanup]));
      }
      for (const evidence of commands.evidence) {
        phases.push(planned("evidence", [...evidence]));
      }
      return phases;
    }
    default: {
      const exhaustive: never = surface;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
}

export function substitute(
  argv: string[],
  vars: { runId: string | null; repo: string },
): string[] {
  if (vars.runId === null && needsRunId(argv)) {
    throw new VerifyError(
      "precondition",
      "Placeholder <run-id> needs a run id",
      "omp-verify proof run",
    );
  }
  const runId = vars.runId;
  return argv.map((arg) => {
    const withRunId = runId === null ? arg : arg.replaceAll("<run-id>", runId);
    return withRunId.replaceAll("<repo>", vars.repo);
  });
}

export interface PhaseResult {
  phase: ProofPhase;
  argv: string[];
  exitCode: number | null;
  ok: boolean;
  durationMs: number;
  timedOut: boolean;
  envelope: unknown;
  failureDetail?: string;
}

export function proofOutcome(input: {
  results: PhaseResult[];
  runIds: string[];
  feature: string;
  driverVersion: string;
  now: string;
}): { ok: true; proven: Proven } | { ok: false; failed: PhaseResult } {
  const failed = input.results.find((result) => !result.ok);
  if (failed !== undefined) {
    return { ok: false, failed };
  }
  const firstRunId = input.runIds[0];
  if (firstRunId === undefined) {
    throw new VerifyError(
      "precondition",
      "Proof recorded no runs",
      "rerun omp-verify proof run",
    );
  }
  return {
    ok: true,
    proven: {
      runId: firstRunId,
      runIds: [...input.runIds],
      feature: input.feature,
      at: input.now,
      driverVersion: input.driverVersion,
    },
  };
}
