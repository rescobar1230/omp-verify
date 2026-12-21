import { VerifyError } from "../core/errors.ts";
import {
  COMMANDS,
  GLOBAL_OPTIONS,
  GROUPS,
  type CommandSpec,
  type GroupEntry,
  type OptionSpec,
} from "./registry.ts";

export interface HelpData {
  usage: string;
  summary: string;
  subcommands: Array<{ name: string; summary: string }>;
  options: OptionSpec[];
  examples: string[];
  notes?: string[];
}

function serializeOption(option: OptionSpec): OptionSpec {
  return {
    name: option.name,
    type: option.type,
    default: option.default ?? null,
    description: option.description,
    ...(option.required === undefined ? {} : { required: option.required }),
  };
}

function directSubcommands(path: string[]): Array<{ name: string; summary: string }> {
  return COMMANDS.filter(
    (command) =>
      command.path.length === path.length + 1 &&
      path.every((part, index) => command.path[index] === part),
  )
    .map((command) => ({
      name: command.path[command.path.length - 1] ?? "",
      summary: command.summary,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function topLevelHelp(): HelpData {
  return {
    usage: "omp-verify [options] <command> [args]",
    summary: "Control CLI for omp-verify verification drivers and shared commands.",
    subcommands: GROUPS.map((group) => ({
      name: group.name,
      summary: group.summary,
    })),
    options: GLOBAL_OPTIONS.map(serializeOption),
    examples: ["omp-verify --help", "omp-verify version"],
  };
}

function groupHelp(group: GroupEntry): HelpData {
  return {
    usage: `omp-verify ${group.name} [command] [options]`,
    summary: group.summary,
    subcommands: directSubcommands([group.name]),
    options: GLOBAL_OPTIONS.map(serializeOption),
    examples: [`omp-verify ${group.name} --help`],
  };
}

function commandHelp(spec: CommandSpec): HelpData {
  const usage = `omp-verify ${spec.path.join(" ")} [options]`;
  const options = [
    ...GLOBAL_OPTIONS.map(serializeOption),
    ...spec.options.map(serializeOption),
  ];
  return {
    usage,
    summary: spec.summary,
    subcommands: directSubcommands(spec.path),
    options,
    examples: [...spec.examples],
    ...(spec.notes === undefined ? {} : { notes: [...spec.notes] }),
  };
}

export function helpFor(positionals: string[]): HelpData {
  if (positionals.length === 0) {
    return topLevelHelp();
  }
  const command = COMMANDS.find(
    (candidate) =>
      candidate.path.length === positionals.length &&
      candidate.path.every((part, index) => part === positionals[index]),
  );
  if (command) {
    return commandHelp(command);
  }
  const first = positionals[0] ?? "";
  const group = GROUPS.find((entry) => entry.name === first);
  if (!group) {
    throw new VerifyError(
      "usage",
      `Unknown command: ${first}`,
      "omp-verify --help",
    );
  }
  if (positionals.length === 1) {
    return groupHelp(group);
  }
  const unknown = positionals[1] ?? "";
  throw new VerifyError(
    "usage",
    `Unknown command: ${unknown}`,
    `omp-verify ${first} --help`,
  );
}
