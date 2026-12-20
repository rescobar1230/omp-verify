import type { RepoConfig } from "./config.ts";
import type { Detection, FeatureCandidate, RunCommand, SurfaceKind } from "./detect.ts";

export interface SkillCommands {
  launch: string[][];
  doctor: string[][];
  evidence: string[][];
  stop: string[][];
  cleanup: string[][];
}

function repoPath(path: string): string {
  return `<repo>/${path.replace(/^\.\//, "")}`;
}

function absolutizeRunArgv(command: string[]): string[] {
  const first = command[0];
  if (first === undefined) {
    return [];
  }
  if (first === "uv" && command[1] === "run") {
    return ["uv", "run", "--project", "<repo>", ...command.slice(2)];
  }
  if (first === "node" && command[1] !== undefined) {
    return ["node", repoPath(command[1]), ...command.slice(2)];
  }
  if (first === "python" && command[1] === "-m") {
    return [...command];
  }
  return [repoPath(first), ...command.slice(1)];
}

export function skillCommands(config: RepoConfig): SkillCommands {
  const surface = config.surface;
  if (surface === undefined) {
    throw new Error("RepoConfig.surface is required for skillCommands");
  }
  switch (surface) {
    case "omp-extension":
    case "omp-skill":
      return {
        launch: [["omp-verify", "omp", "launch"]],
        doctor: [["omp-verify", "doctor", "--run", "<run-id>"]],
        evidence: [["omp-verify", "evidence", "--run", "<run-id>"]],
        stop: [["omp-verify", "omp", "stop", "--run", "<run-id>"]],
        cleanup: [["omp-verify", "cleanup", "--run", "<run-id>"]],
      };
    case "node-cli":
    case "python-cli":
      return {
        launch: [],
        doctor: [
          [
            "omp-verify",
            "cli",
            "run",
            "--expect-exit",
            "0",
            "--",
            ...absolutizeRunArgv(config.run?.command ?? []),
            "--help",
          ],
        ],
        evidence: [["omp-verify", "evidence", "--run", "<run-id>"]],
        stop: [],
        cleanup: [["omp-verify", "cleanup", "--run", "<run-id>"]],
      };
    default: {
      const exhaustive: never = surface;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
}

function commandLines(commands: string[][], emptyText: string): string[] {
  if (commands.length === 0) {
    return [emptyText];
  }
  return ["```sh", ...commands.map((argv) => argv.join(" ")), "```"];
}

export function renderSkillMd(input: {
  repoName: string;
  config: RepoConfig;
  commands: SkillCommands;
}): string {
  const surface = input.config.surface ?? "unknown";
  const lines: string[] = [
    "---",
    "name: verify",
    `description: Use to verify a change to ${input.repoName} live before review (${surface} surface)`,
    "---",
    "",
    `# Verify ${input.repoName}`,
    "",
    "Status: Draft until `proven` in config.json is set by `omp-verify proof run`.",
    "",
    "## Launch",
    "",
    ...commandLines(
      input.commands.launch,
      "No separate launch step: each `cli run` step creates its own run.",
    ),
    "",
    "## Doctor",
    "",
    ...commandLines(input.commands.doctor, "No doctor command for this surface."),
    "",
    "## Drive",
    "",
    "Feature map index: [features/README.md](features/README.md).",
    "",
    "A missing precondition makes the journey fail and goes into Gotchas; a journey is never weakened to pass.",
    "",
    "## Evidence",
    "",
    ...commandLines(input.commands.evidence, "No evidence command for this surface."),
    "",
    "## Cleanup",
    "",
    ...(input.commands.stop.length > 0
      ? [...commandLines(input.commands.stop, ""), ...(input.commands.cleanup.length > 0 ? [""] : [])]
      : []),
    ...commandLines(input.commands.cleanup, "No cleanup command for this surface."),
    "",
  ];
  return lines.join("\n");
}

function matchesSurface(kind: FeatureCandidate["kind"], surface: SurfaceKind): boolean {
  switch (surface) {
    case "omp-extension":
      return kind === "tool" || kind === "command";
    case "omp-skill":
      return kind === "skill";
    case "node-cli":
      return kind === "bin";
    case "python-cli":
      return kind === "script";
    default: {
      const exhaustive: never = surface;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
}

export function featureCandidatesForSurface(
  candidates: FeatureCandidate[],
  surface: SurfaceKind,
): FeatureCandidate[] {
  return candidates.filter((candidate) => matchesSurface(candidate.kind, surface));
}

export function renderIndex(features: Array<{ id: string; title: string }>): string {
  const lines: string[] = [
    "# Features",
    "",
    "Driving conventions: on omp surfaces, the run comes from SKILL.md Launch; on CLI surfaces, every `cli run` step creates its own run. `<run-id>` is always the most recent run created in this journey. `<repo>` is the absolute repo root. A missing precondition fails the journey and goes into Gotchas, never a weaker journey.",
    "",
    "Feature-file grammar: `omp-verify map check --help`.",
    "",
  ];
  for (const feature of features) {
    lines.push(`- [${feature.title}](${feature.id}.md)`);
  }
  lines.push("");
  return lines.join("\n");
}

export function seedFeature(
  candidate: FeatureCandidate,
  ctx: { surface: SurfaceKind; run: RunCommand | null },
): { file: string; text: string } {
  const title = candidate.title;
  let entryPoint: string;
  let precondition: string;
  let steps: Array<{ action: string; command: string; result: string }>;
  const gotchas: string[] = [
    `Seeded by omp-verify init from \`${candidate.source.path}:${candidate.source.line}\`; refine after the first live drive.`,
  ];
  const ompPrecondition =
    "Run launched with `omp-verify omp launch`; its run id is `<run-id>`.";

  switch (candidate.kind) {
    case "tool":
      entryPoint = `In an omp session with this extension loaded, call the \`${title}\` tool.`;
      precondition = ompPrecondition;
      steps = [
        {
          action: `Call the ${title} tool once`,
          command: `omp-verify omp prompt --run <run-id> -- "Use the ${title} tool once with a minimal valid input, then reply done."`,
          result: "exit 0; `data.status` is `completed`",
        },
        {
          action: `Assert the ${title} tool was called without error`,
          command: `omp-verify omp tools --run <run-id> --expect-called ${title} --expect-no-error`,
          result: `exit 0; assertion \`tools: called ${title}\` passed`,
        },
      ];
      break;
    case "command":
      entryPoint = `In an omp session with this extension loaded, run the \`/${title}\` command.`;
      precondition = ompPrecondition;
      steps = [
        {
          action: `Run the /${title} command`,
          command: `omp-verify omp prompt --run <run-id> -- "/${title}"`,
          result: "exit 0; `data.status` is `completed`",
        },
        {
          action: "Assert the session settled",
          command: "omp-verify omp state --run <run-id> --expect isSettled=true",
          result: "exit 0; assertion `state: isSettled=true` passed",
        },
      ];
      break;
    case "skill":
      entryPoint = `In an omp session, load the \`${title}\` skill or read \`skill://${title}\`.`;
      precondition = ompPrecondition;
      steps = [
        {
          action: `Read and follow the ${title} skill once`,
          command: `omp-verify omp prompt --run <run-id> -- "Read skill://${title} and follow it for one minimal example, then reply done."`,
          result: "exit 0; `data.status` is `completed`",
        },
        {
          action: `Assert the ${title} skill was read`,
          command: `omp-verify omp tools --run <run-id> --expect-called read --expect-args '{"path":"skill://${title}"}'`,
          result: `exit 0; assertion \`tools: called read with {"path":"skill://${title}"}\` passed`,
        },
      ];
      break;
    case "bin":
    case "script": {
      entryPoint = `Run the \`${title}\` command from the repository root.`;
      precondition =
        "Each `cli run` step creates its own run in a scratch directory; `<run-id>` is the most recent run created in this journey.";
      const candidateSource =
        candidate.kind === "bin"
          ? `package.json#bin.${title}`
          : `pyproject.toml#project.scripts.${title}`;
      const named = ctx.run !== null && ctx.run.source === candidateSource;
      let baseArgv: string[];
      if (named) {
        baseArgv = absolutizeRunArgv(ctx.run?.command ?? []);
      } else {
        const uvRun =
          ctx.run !== null && ctx.run.command[0] === "uv" && ctx.run.command[1] === "run";
        baseArgv = uvRun
          ? ["uv", "run", "--project", "<repo>", title]
          : [title];
      }
      const argv = [...baseArgv, "--help"];
      steps = [
        {
          action: `Run ${title} --help`,
          command: `omp-verify cli run --expect-exit 0 -- ${argv.join(" ")}`,
          result: "exit 0; `data.exitCode` is 0 and `data.stdout` is non-empty",
        },
        {
          action: "Check the evidence summary",
          command: "omp-verify evidence --run <run-id>",
          result: "exit 0; `data.summary.passed` is true",
        },
      ];
      gotchas.push(
        `Assumes \`${title} --help\` exits 0; if it does not, the journey fails here (never weaken it).`,
      );
      if (!named) {
        gotchas.push(
          `Assumes \`${title}\` is installed on PATH; if it is not, the journey fails here (never weaken it).`,
        );
      }
      break;
    }
    default: {
      const exhaustive: never = candidate.kind;
      throw new Error(`Unhandled candidate kind: ${String(exhaustive)}`);
    }
  }

  const lines: string[] = [
    `# ${title}`,
    "",
    `Seeded from \`${candidate.source.path}:${candidate.source.line}\` by omp-verify init.`,
    "",
    "## Sub-features",
    "",
    `- ${title}`,
    "",
    "## How to get to it (user POV)",
    "",
    entryPoint,
    "",
    "## Driving it with omp-verify",
    "",
    "- Preconditions:",
    `  - ${precondition}`,
  ];
  steps.forEach((step, index) => {
    lines.push(
      `- Step ${index + 1}: ${step.action}`,
      `  - Command: \`${step.command}\``,
      `  - Result: ${step.result}`,
    );
  });
  lines.push("", "## Gotchas", "", ...gotchas.map((line) => `- ${line}`), "");
  return { file: `${candidate.id}.md`, text: lines.join("\n") };
}

export interface InitPlan {
  skillDir: string;
  config: RepoConfig;
  files: Array<{ path: string; text: string; action: "create" | "overwrite" }>;
  refused: boolean;
}

export function planInit(input: {
  detection: Detection;
  surface: SurfaceKind;
  options: {
    model: string | null;
    thinking: string | null;
    maxCostUsd: number | null;
    maxTimeSec: number | null;
    force: boolean;
  };
  driverVersion: string;
  existing: string[];
  repoName: string;
}): InitPlan {
  const skillDir = ".omp/skills/verify";
  const surface = input.surface;
  let extensions: string[];
  let skills: string[];
  let run: RepoConfig["run"];
  switch (surface) {
    case "omp-extension":
      extensions = input.detection.extensions;
      skills = [];
      run = undefined;
      break;
    case "omp-skill":
      extensions = [];
      skills = input.detection.skills;
      run = undefined;
      break;
    case "node-cli":
    case "python-cli":
      extensions = [];
      skills = [];
      run =
        input.detection.run === null
          ? undefined
          : { command: [...input.detection.run.command] };
      break;
    default: {
      const exhaustive: never = surface;
      throw new Error(`Unhandled surface kind: ${String(exhaustive)}`);
    }
  }
  const launch: NonNullable<RepoConfig["launch"]> = {
    extensions,
    skills,
    maxCostUsd: input.options.maxCostUsd ?? 0.5,
    maxTimeSec: input.options.maxTimeSec ?? 600,
    ...(input.options.model === null ? {} : { model: input.options.model }),
    ...(input.options.thinking === null ? {} : { thinking: input.options.thinking }),
  };
  const config: RepoConfig = {
    driver: { name: "omp-verify", version: input.driverVersion },
    surface,
    launch,
    ...(run === undefined ? {} : { run }),
    proven: null,
  };
  const features = featureCandidatesForSurface(input.detection.featureCandidates, surface);
  const existing = new Set(input.existing);
  const actionFor = (path: string): "create" | "overwrite" =>
    existing.has(path) ? "overwrite" : "create";
  const files: InitPlan["files"] = [
    {
      path: `${skillDir}/config.json`,
      text: `${JSON.stringify(config, null, 2)}\n`,
      action: actionFor(`${skillDir}/config.json`),
    },
    {
      path: `${skillDir}/SKILL.md`,
      text: renderSkillMd({
        repoName: input.repoName,
        config,
        commands: skillCommands(config),
      }),
      action: actionFor(`${skillDir}/SKILL.md`),
    },
    {
      path: `${skillDir}/features/README.md`,
      text: renderIndex(features.map(({ id, title }) => ({ id, title }))),
      action: actionFor(`${skillDir}/features/README.md`),
    },
    ...features.map((candidate) => {
      const seed = seedFeature(candidate, {
        surface,
        run: input.detection.run,
      });
      const path = `${skillDir}/features/${seed.file}`;
      return {
        path,
        text: seed.text,
        action: actionFor(path),
      };
    }),
  ];
  const refused = input.detection.existingSkill !== null && !input.options.force;
  return { skillDir, config, files, refused };
}
