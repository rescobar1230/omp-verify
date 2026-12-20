import { spawnSync } from "node:child_process";
import { VerifyError } from "../../core/errors.ts";

export interface TmuxTarget {
  socket: string;
  window: string;
}

export function tmuxAvailable(): string | null {
  const result = spawnSync("tmux", ["-V"], { encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) {
    return null;
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return output.length > 0 ? output : null;
}

export function newSession(
  t: TmuxTarget,
  opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number; command: string[] },
): { panePid: number } {
  const env: NodeJS.ProcessEnv = { ...opts.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const result = spawnSync(
    "tmux",
    [
      "-L",
      t.socket,
      "new-session",
      "-d",
      "-s",
      t.window,
      "-n",
      t.window,
      "-x",
      String(opts.cols),
      "-y",
      String(opts.rows),
      "-c",
      opts.cwd,
      "-P",
      "-F",
      "#{pane_pid}",
      "--",
      ...opts.command,
    ],
    { encoding: "utf8", env },
  );
  if (result.error !== undefined) {
    throw new VerifyError(
      "precondition",
      `tmux new-session failed: ${result.error.message}`,
      "omp-verify doctor",
    );
  }
  if (result.status !== 0) {
    const detail =
      `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim() ||
      `exit code ${result.status ?? "null"}`;
    throw new VerifyError(
      "precondition",
      `tmux new-session failed: ${detail}`,
      "omp-verify doctor",
    );
  }
  const pidText = (result.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
  const panePid = Number(pidText);
  if (!Number.isInteger(panePid) || panePid <= 0) {
    throw new VerifyError(
      "precondition",
      `tmux new-session returned an invalid pane pid: ${pidText}`,
      "omp-verify doctor",
    );
  }
  return { panePid };
}

export function sendKeys(
  t: TmuxTarget,
  keys: string[],
  literal: boolean,
  opts?: { timeoutMs?: number },
): void {
  const args = ["-L", t.socket, "send-keys", "-t", t.window];
  if (literal) {
    args.push("-l");
  }
  args.push(...keys);
  const timeoutMs = opts?.timeoutMs;
  const spawnOptions: { encoding: "utf8"; timeout?: number } = { encoding: "utf8" };
  if (timeoutMs !== undefined && timeoutMs > 0) {
    spawnOptions.timeout = timeoutMs;
  }
  const result = spawnSync("tmux", args, spawnOptions);
  if (result.error !== undefined) {
    const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    const message = timedOut
      ? `tmux send-keys timed out after ${timeoutMs ?? 0}ms`
      : `tmux send-keys failed: ${result.error.message}`;
    throw new VerifyError(
      "precondition",
      message,
      `omp-verify omp screen --run ${t.window}`,
    );
  }
  if (result.status !== 0) {
    const detail =
      `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim() ||
      `exit code ${result.status ?? "null"}`;
    throw new VerifyError(
      "precondition",
      `tmux send-keys failed: ${detail}`,
      `omp-verify omp screen --run ${t.window}`,
    );
  }
}

export function capturePane(t: TmuxTarget): string {
  const result = spawnSync(
    "tmux",
    ["-L", t.socket, "capture-pane", "-p", "-J", "-t", t.window],
    { encoding: "utf8" },
  );
  if (result.error !== undefined) {
    throw new VerifyError(
      "precondition",
      `tmux capture-pane failed: ${result.error.message}`,
      `omp-verify evidence --run ${t.window}`,
    );
  }
  if (result.status !== 0) {
    const detail =
      `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim() ||
      `exit code ${result.status ?? "null"}`;
    throw new VerifyError(
      "precondition",
      `tmux capture-pane failed: ${detail}`,
      `omp-verify evidence --run ${t.window}`,
    );
  }
  return result.stdout ?? "";
}

const KILL_SERVER_TIMEOUT_MS = 5000;

export function killServer(socket: string): "killed" | "no_server" {
  const result = spawnSync("tmux", ["-L", socket, "kill-server"], {
    encoding: "utf8",
    timeout: KILL_SERVER_TIMEOUT_MS,
  });
  if (result.error !== undefined) {
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") {
      return "no_server";
    }
    throw new VerifyError(
      "precondition",
      `tmux -L ${socket} kill-server failed: ${result.error.message}`,
      "omp-verify doctor",
    );
  }
  if (result.status === 0) {
    return "killed";
  }
  const output = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  if (/no server running|error connecting/i.test(output)) {
    return "no_server";
  }
  const detail = output.trim() || `exit code ${result.status ?? "null"}`;
  throw new VerifyError(
    "precondition",
    `tmux -L ${socket} kill-server failed: ${detail}`,
    "omp-verify doctor",
  );
}
