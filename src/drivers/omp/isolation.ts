export const ISOLATION_OVERLAY = "skills:\n  enableAgentsUser: false\n  enablePiUser: false\n";

export interface IsolationInput {
  runId: string;
  scratchDir: string;
  overlayPath: string;
  extensions: string[];
  maxCostUsd: number;
  maxTimeSec: number;
  lane: "rpc" | "tmux";
  model?: string;
  thinking?: string;
}

export function profileName(runId: string): string {
  return `omp-verify-${runId}`;
}

export function ompArgs(input: IsolationInput): string[] {
  const args: string[] = [];
  if (input.lane === "rpc") {
    args.push("--mode", "rpc", "--no-ui");
  }
  args.push(
    "--profile",
    profileName(input.runId),
    "--no-extensions",
    ...input.extensions.flatMap((extension) => ["-e", extension]),
    "--no-rules",
    "--no-context-files",
    "--config",
    input.overlayPath,
    "--cwd",
    input.scratchDir,
    "--max-cost",
    String(input.maxCostUsd),
    "--max-time",
    String(input.maxTimeSec),
  );
  if (input.lane === "tmux") {
    args.push(
      "--model",
      input.model ?? "haiku",
      "--thinking",
      input.thinking ?? "high",
    );
  }
  return args;
}

export function ompEnv(source: NodeJS.ProcessEnv, runId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  delete env.PI_PROFILE;
  delete env.PI_CODING_AGENT_DIR;
  env.OMP_PROFILE = profileName(runId);
  return env;
}
