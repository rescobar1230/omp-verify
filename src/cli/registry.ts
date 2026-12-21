import type { RepoConfig } from "../core/config.ts";

export interface OptionSpec {
  name: string;
  type: "string" | "number" | "boolean" | "string[]";
  default?: unknown;
  description: string;
  required?: boolean;
}

export interface CommandSpec {
  path: string[];
  summary: string;
  options: OptionSpec[];
  examples: string[];
  notes?: string[];
  acceptsPositionals?: boolean;
  run(args: ParsedArgs, ctx: CommandContext): Promise<unknown>;
}

export interface CommandContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: RepoConfig | null;
  configPath: string | null;
  version: string;
}

export interface ParsedArgs {
  positionals: string[];
  options: Record<string, unknown>;
  sequence: { name: string; value: unknown }[];
}

export interface GroupEntry {
  name: string;
  summary: string;
}

export const GROUPS: GroupEntry[] = [
  { name: "omp", summary: "Drive an isolated omp instance over RPC or tmux." },
  { name: "cli", summary: "Run and observe a CLI command in a scratch directory." },
  { name: "doctor", summary: "Check host prerequisites and loaded extensions." },
  { name: "evidence", summary: "Print a run's evidence path and summary." },
  { name: "cleanup", summary: "Remove a run's scratch and recorded processes; keep its evidence" },
  { name: "detect", summary: "Inspect a repo and report its surface, run command, harnesses and feature candidates." },
  { name: "init", summary: "Write a repo's verify skill: pinned config, SKILL.md and a seeded feature map." },
  { name: "map", summary: "Check a repo's feature map against the feature-map contract." },
  { name: "proof", summary: "Prove a repo's verify skill end to end and record the proof in its config." },
  { name: "maintain", summary: "Drive every feature of a repo's verify skill live and decide one maintain outcome." },
  { name: "version", summary: "Print the omp-verify driver version." },
];

export const GLOBAL_OPTIONS: OptionSpec[] = [
  {
    name: "--config",
    type: "string",
    default: null,
    description: "Path to the repo verify config JSON; defaults to discovery from cwd",
  },
  {
    name: "--help",
    type: "boolean",
    default: false,
    description: "Print help JSON for this level and exit",
  },
];

export const COMMANDS: CommandSpec[] = [];

export function register(spec: CommandSpec): void {
  COMMANDS.push(spec);
}

export function valueOptionNames(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const option of [
    ...GLOBAL_OPTIONS,
    ...COMMANDS.flatMap((command) => command.options),
  ]) {
    if (option.type !== "boolean") {
      names.add(option.name);
    }
  }
  return names;
}
