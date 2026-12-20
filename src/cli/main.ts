import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkPin,
  findConfig,
  loadConfig,
  type RepoConfig,
} from "../core/config.ts";
import { exitCodeFor, VerifyError } from "../core/errors.ts";
import { helpFor } from "./help.ts";
import { writeEnvelope } from "./output.ts";
import {
  COMMANDS,
  GLOBAL_OPTIONS,
  GROUPS,
  type CommandSpec,
  type GroupEntry,
  type OptionSpec,
  type ParsedArgs,
} from "./registry.ts";

// D38 builds a runtime registry from every command module, so a static import list cannot know them.
const commandsDir = fileURLToPath(new URL("./commands/", import.meta.url));
for (const entry of readdirSync(commandsDir).filter((name) => name.endsWith(".ts")).sort()) {
  await import(pathToFileURL(join(commandsDir, entry)).href);
}

interface ParsedCli {
  positionals: string[];
  values: Map<string, unknown>;
  optionNames: Set<string>;
  help: boolean;
  sequence: { name: string; value: unknown }[];
}

interface CliState {
  command: string;
}

type ResolvedPath =
  | { kind: "top" }
  | { kind: "group"; group: GroupEntry }
  | { kind: "command"; spec: CommandSpec; positionals: string[] };

function readDriverVersion(): string {
  const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
  const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (
    typeof pkg === "object" &&
    pkg !== null &&
    "version" in pkg &&
    typeof pkg.version === "string"
  ) {
    return pkg.version;
  }
  throw new Error(`package.json at ${pkgPath} has no version string`);
}

function allOptionSpecs(): Map<string, OptionSpec> {
  const specs = new Map<string, OptionSpec>();
  for (const spec of [
    ...GLOBAL_OPTIONS,
    ...COMMANDS.flatMap((command) => command.options),
  ]) {
    specs.set(spec.name, spec);
  }
  return specs;
}

function longestCommandPrefix(positionals: string[]): CommandSpec | null {
  let best: CommandSpec | null = null;
  for (const command of COMMANDS) {
    if (command.path.length > positionals.length) {
      continue;
    }
    if (command.path.every((part, index) => part === positionals[index])) {
      if (!best || command.path.length > best.path.length) {
        best = command;
      }
    }
  }
  return best;
}

function commandPathFor(positionals: string[]): string {
  const command = longestCommandPrefix(positionals);
  if (command) {
    return command.path.join(" ");
  }
  const first = positionals[0];
  if (first !== undefined && GROUPS.some((group) => group.name === first)) {
    return first;
  }
  return "omp-verify";
}

function nearestHelpFix(positionals: string[]): string {
  if (positionals.length === 0) {
    return "omp-verify --help";
  }
  const command = longestCommandPrefix(positionals);
  if (command) {
    return `omp-verify ${command.path.join(" ")} --help`;
  }
  const first = positionals[0] ?? "";
  if (GROUPS.some((group) => group.name === first)) {
    return `omp-verify ${first} --help`;
  }
  return "omp-verify --help";
}

function convertValue(
  spec: OptionSpec,
  rawValue: string,
  positionalsSoFar: string[],
): unknown {
  switch (spec.type) {
    case "string":
    case "string[]":
      return rawValue;
    case "number": {
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed)) {
        throw new VerifyError(
          "usage",
          `Option ${spec.name} requires a number, got: ${rawValue}`,
          nearestHelpFix(positionalsSoFar),
        );
      }
      return parsed;
    }
    case "boolean":
      throw new VerifyError(
        "usage",
        `Option ${spec.name} does not take a value`,
        nearestHelpFix(positionalsSoFar),
      );
  }
}

function parseArgs(argv: string[], state: CliState): ParsedCli {
  const specs = allOptionSpecs();
  const positionals: string[] = [];
  const values = new Map<string, unknown>();
  const optionNames = new Set<string>();
  let help = false;
  const sequence: { name: string; value: unknown }[] = [];

  try {
    for (let index = 0; index < argv.length; index += 1) {
      const token = argv[index] ?? "";
      if (token === "--") {
        positionals.push(...argv.slice(index + 1));
        break;
      }
      if (!token.startsWith("-") || token === "-") {
        positionals.push(token);
        continue;
      }
  
      const equalsIndex = token.indexOf("=");
      const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
      const inlineValue =
        equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);
      const spec = specs.get(name);
      if (!spec) {
        throw new VerifyError(
          "usage",
          `Unknown option: ${token}`,
          nearestHelpFix(positionals),
        );
      }
      optionNames.add(name);
  
      if (spec.type === "boolean") {
        if (inlineValue !== undefined) {
          throw new VerifyError(
            "usage",
            `Option ${spec.name} does not take a value`,
            nearestHelpFix(positionals),
          );
        }
        values.set(spec.name, true);
        sequence.push({ name: spec.name, value: true });
        if (spec.name === "--help") {
          help = true;
        }
        continue;
      }
  
      let rawValue = inlineValue;
      if (rawValue === undefined) {
        const next = argv[index + 1];
        if (next === undefined || (next.startsWith("-") && next !== "-")) {
          throw new VerifyError(
            "usage",
            `Option ${spec.name} requires a value`,
            nearestHelpFix(positionals),
          );
        }
        rawValue = next;
        index += 1;
      }
      const converted = convertValue(spec, rawValue, positionals);
      sequence.push({ name: spec.name, value: converted });
      if (spec.type === "string[]") {
        const existing = values.get(spec.name);
        const list = Array.isArray(existing) ? existing : [];
        list.push(converted);
        values.set(spec.name, list);
      } else {
        values.set(spec.name, converted);
      }
    }
  } catch (error) {
    if (error instanceof VerifyError) {
      state.command = commandPathFor(positionals);
    }
    throw error;
  }

  return { positionals, values, optionNames, help, sequence };
}

function resolvePositionals(positionals: string[]): ResolvedPath {
  if (positionals.length === 0) {
    return { kind: "top" };
  }
  const command = longestCommandPrefix(positionals);
  if (command) {
    const trailing = positionals.slice(command.path.length);
    const acceptsPositionals = command.acceptsPositionals === true;
    if (trailing.length === 0) {
      return { kind: "command", spec: command, positionals: [] };
    }
    if (acceptsPositionals) {
      return { kind: "command", spec: command, positionals: trailing };
    }
    const unknown = trailing[0] ?? "";
    throw new VerifyError(
      "usage",
      `Unknown command: ${unknown}`,
      `omp-verify ${command.path.join(" ")} --help`,
    );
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
    return { kind: "group", group };
  }
  const unknown = positionals[1] ?? "";
  throw new VerifyError(
    "usage",
    `Unknown command: ${unknown}`,
    `omp-verify ${first} --help`,
  );
}

function optionValues(
  specs: OptionSpec[],
  parsed: ParsedCli,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const spec of specs) {
    if (parsed.values.has(spec.name)) {
      values[spec.name] = parsed.values.get(spec.name);
    } else if (spec.default !== undefined) {
      values[spec.name] = spec.default;
    }
  }
  return values;
}

async function main(state: CliState): Promise<void> {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv, state);
  state.command = commandPathFor(parsed.positionals);

  if (argv.length === 0 || parsed.help) {
    writeEnvelope(process.stdout, {
      ok: true,
      command: "help",
      data: helpFor(parsed.positionals),
    });
    return;
  }

  const resolved = resolvePositionals(parsed.positionals);
  if (resolved.kind === "command") {
    state.command = resolved.spec.path.join(" ");
  } else if (resolved.kind === "group") {
    state.command = resolved.group.name;
  }
  const allowedOptions = new Set(GLOBAL_OPTIONS.map((option) => option.name));
  if (resolved.kind === "command") {
    for (const option of resolved.spec.options) {
      allowedOptions.add(option.name);
    }
  }
  for (const name of parsed.optionNames) {
    if (!allowedOptions.has(name)) {
      throw new VerifyError(
        "usage",
        `Unknown option: ${name}`,
        nearestHelpFix(parsed.positionals),
      );
    }
  }

  if (resolved.kind === "top") {
    writeEnvelope(process.stdout, {
      ok: true,
      command: "help",
      data: helpFor([]),
    });
    return;
  }

  const version = readDriverVersion();
  const isVersion =
    resolved.kind === "command" &&
    resolved.spec.path.length === 1 &&
    resolved.spec.path[0] === "version";

  let config: RepoConfig | null = null;
  let resolvedConfigPath: string | null = null;
  if (!isVersion) {
    const rawConfig = parsed.values.get("--config");
    const explicitConfig = typeof rawConfig === "string" ? rawConfig : undefined;
    resolvedConfigPath = findConfig(process.cwd(), explicitConfig);
    if (resolvedConfigPath !== null) {
      config = loadConfig(resolvedConfigPath);
      checkPin(config, version, resolvedConfigPath);
    }
  }

  if (resolved.kind === "command") {
    const args: ParsedArgs = {
      positionals: resolved.positionals,
      options: optionValues(
        [...GLOBAL_OPTIONS, ...resolved.spec.options],
        parsed,
      ),
      sequence: parsed.sequence,
    };
    const data = await resolved.spec.run(args, {
      cwd: process.cwd(),
      env: process.env,
      config,
      configPath: resolvedConfigPath,
      version,
    });
    writeEnvelope(process.stdout, {
      ok: true,
      command: resolved.spec.path.join(" "),
      data,
    });
    return;
  }

  throw new VerifyError(
    "usage",
    `Group "${resolved.group.name}" has no implemented command in this driver version`,
    "omp-verify --help",
  );
}

const commandState: CliState = { command: "omp-verify" };
try {
  await main(commandState);
} catch (error) {
  if (error instanceof VerifyError) {
    writeEnvelope(process.stdout, {
      ok: false,
      command: commandState.command,
      error: {
        code: error.code,
        message: error.message,
        fix: error.fix,
        ...(error.context === undefined ? {} : { context: error.context }),
      },
    });
    process.exitCode = exitCodeFor(error.code);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    writeEnvelope(process.stdout, {
      ok: false,
      command: commandState.command,
      error: {
        code: "precondition",
        message: `Unexpected error: ${message}`,
        fix: "omp-verify --help",
      },
    });
    process.exitCode = 2;
  }
}
