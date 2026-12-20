import { VerifyError } from "../../core/errors.ts";

export interface Caps {
  maxCostUsd: number;
  maxTimeSec: number;
  source: {
    cost: "option" | "config" | "default";
    time: "option" | "config" | "default";
  };
}

export const DEFAULT_MAX_COST_USD = 0.5;
export const DEFAULT_MAX_TIME_SEC = 600;
export const BACKSTOP_GRACE_SEC = 30;

const MAX_TIMER_DELAY_MS = 2147483647;

export function nextBackstopDelayMs(deadlineMs: number, nowMs: number): number {
  const remainingMs = deadlineMs - nowMs;
  if (remainingMs <= 0) {
    return 0;
  }
  return Math.min(remainingMs, MAX_TIMER_DELAY_MS);
}

export function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function invalidOption(option: string): never {
  throw new VerifyError(
    "usage",
    `${option} must be a positive finite number`,
    `pass a positive finite number to ${option}`,
  );
}

function invalidConfig(path: string, key: string): never {
  throw new VerifyError(
    "usage",
    `Config ${path} ${key} must be a positive finite number`,
    `edit ${path} so ${key} is a positive finite number`,
  );
}

export function resolveCaps(
  options: { maxCost: unknown; maxTime: unknown },
  config: { maxCostUsd?: unknown; maxTimeSec?: unknown; path: string } | null,
): Caps {
  let configMaxCostUsd: number | undefined;
  let configMaxTimeSec: number | undefined;
  if (config !== null) {
    if (config.maxCostUsd !== undefined) {
      if (!isPositiveFinite(config.maxCostUsd)) {
        invalidConfig(config.path, "launch.maxCostUsd");
      }
      configMaxCostUsd = config.maxCostUsd;
    }
    if (config.maxTimeSec !== undefined) {
      if (!isPositiveFinite(config.maxTimeSec)) {
        invalidConfig(config.path, "launch.maxTimeSec");
      }
      configMaxTimeSec = config.maxTimeSec;
    }
  }

  let maxCostUsd: number;
  let costSource: "option" | "config" | "default";
  if (options.maxCost === undefined || options.maxCost === null) {
    if (configMaxCostUsd !== undefined) {
      maxCostUsd = configMaxCostUsd;
      costSource = "config";
    } else {
      maxCostUsd = DEFAULT_MAX_COST_USD;
      costSource = "default";
    }
  } else {
    if (!isPositiveFinite(options.maxCost)) {
      invalidOption("--max-cost");
    }
    maxCostUsd = options.maxCost;
    costSource = "option";
  }

  let maxTimeSec: number;
  let timeSource: "option" | "config" | "default";
  if (options.maxTime === undefined || options.maxTime === null) {
    if (configMaxTimeSec !== undefined) {
      maxTimeSec = configMaxTimeSec;
      timeSource = "config";
    } else {
      maxTimeSec = DEFAULT_MAX_TIME_SEC;
      timeSource = "default";
    }
  } else {
    if (!isPositiveFinite(options.maxTime)) {
      invalidOption("--max-time");
    }
    maxTimeSec = options.maxTime;
    timeSource = "option";
  }

  return {
    maxCostUsd,
    maxTimeSec,
    source: { cost: costSource, time: timeSource },
  };
}

export function isCostCap(
  promptResult: { status: string; error?: { code?: string } } | null,
): boolean {
  return (
    promptResult !== null &&
    promptResult.status === "error" &&
    promptResult.error?.code === "cost_cap"
  );
}

export function capHit(
  promptResult: { status: string; error?: { code?: string } } | null,
  ompExit: { at: string } | null,
  startedAt: string,
  caps: Caps,
): "cost" | "time" | null {
  if (isCostCap(promptResult)) {
    return "cost";
  }
  if (ompExit !== null) {
    const startedMs = Date.parse(startedAt);
    const exitMs = Date.parse(ompExit.at);
    if (
      !Number.isNaN(startedMs) &&
      !Number.isNaN(exitMs) &&
      exitMs - startedMs >= caps.maxTimeSec * 1000
    ) {
      return "time";
    }
  }
  return null;
}
