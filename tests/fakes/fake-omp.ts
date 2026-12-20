import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface FakeResponse {
  success?: boolean;
  data?: unknown;
  error?: string;
  delayMs?: number;
  before?: FakeStep[];
  then?: FakeStep[];
}

export type FakeStep =
  | { frame: Record<string, unknown> }
  | { chunked: Record<string, unknown>; chunkBytes: number }
  | { raw: string }
  | { delayMs: number }
  | { exit: number }
  | { awaitUiResponse: string };

export interface FakeScenario {
  version?: string;
  versionExitCode?: number;
  versionDelayMs?: number;
  ready?: Record<string, unknown> | false;
  exitCode?: number; // used only when ready is false; default 1
  readyDelayMs?: number;
  stderr?: string | string[];
  startup?: FakeStep[];
  responses?: Record<string, FakeResponse | FakeResponse[]>;
  onPrompt?: FakeStep[][];
  onStdinClose?: { exitCode: number; delayMs?: number } | { ignore: true };
  ignoreSigterm?: boolean;
  createProfileDir?: boolean;
  maxTimeBehaviour?: "ignore" | "exit"; // "exit": exit 0 once --max-time seconds elapsed
  tui?: {
    initial: string[];
    onInput: { match: string; print: string[]; delayMs?: number }[];
    redrawEveryMs?: number;
  };
}

const DEFAULT_READY: Record<string, unknown> = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
  supportsBashExcludeFromContext: true,
};

const recordPath = process.env.FAKE_OMP_RECORD;

function record(entry: Record<string, unknown>): void {
  if (recordPath === undefined || recordPath.length === 0) {
    return;
  }
  try {
    mkdirSync(dirname(recordPath), { recursive: true });
    appendFileSync(recordPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Recording must never crash the fake.
  }
}

function loadScenario(): FakeScenario {
  const path = process.env.FAKE_OMP_SCENARIO;
  if (path === undefined || path.length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`scenario ${path} must be a JSON object`);
  }
  // The scenario file is the fake's external input; fields are optional and validated on use.
  const scenario: FakeScenario = parsed as FakeScenario;
  return scenario;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function writeFrame(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function exitWith(code: number): void {
  record({ event: "exit", code });
  process.exitCode = code;
  let pending = 2;
  const done = (): void => {
    pending -= 1;
    if (pending === 0) {
      process.exit(code);
    }
  };
  process.stdout.write("", done);
  process.stderr.write("", done);
}

function writeScenarioStderr(scenario: FakeScenario): void {
  if (scenario.stderr === undefined) {
    return;
  }
  const lines = Array.isArray(scenario.stderr) ? scenario.stderr : [scenario.stderr];
  for (const line of lines) {
    process.stderr.write(`${line}\n`);
  }
}

function replaceIdValue(value: unknown, id: string): unknown {
  if (typeof value === "string") {
    return value.replaceAll("{{id}}", id);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceIdValue(item, id));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = replaceIdValue(entry, id);
    }
    return out;
  }
  return value;
}

const RECORDED_ENV_VALUE_KEYS: Record<string, true> = {
  OMP_PROFILE: true,
  PI_PROFILE: true,
  PI_CODING_AGENT_DIR: true,
};

async function main(): Promise<void> {
  const processStartedAt = Date.now();
  const scenario = loadScenario();
  const argv = process.argv.slice(2);
  const envKeys = Object.keys(process.env).sort();
  const envRecord: Record<string, string> = {};
  for (const key of envKeys) {
    if (RECORDED_ENV_VALUE_KEYS[key] !== true) {
      continue;
    }
    const value = process.env[key];
    if (value !== undefined) {
      envRecord[key] = value;
    }
  }
  record({
    event: "start",
    argv,
    env: envRecord,
    envKeys,
    cwd: process.cwd(),
    pid: process.pid,
  });

  if (argv.includes("--version")) {
    if (scenario.versionDelayMs !== undefined && scenario.versionDelayMs > 0) {
      await sleep(scenario.versionDelayMs);
    }
    writeScenarioStderr(scenario);
    if (scenario.versionExitCode !== undefined && scenario.versionExitCode !== 0) {
      exitWith(scenario.versionExitCode);
      return;
    }
    process.stdout.write(`${scenario.version ?? "19.4.0"}\n`);
    exitWith(0);
    return;
  }

  if (scenario.ignoreSigterm === true) {
    process.on("SIGTERM", () => {});
  }

  if (scenario.maxTimeBehaviour === "exit") {
    const maxTimeIndex = argv.indexOf("--max-time");
    const maxTimeRaw =
      maxTimeIndex === -1 ? Number.NaN : Number(argv[maxTimeIndex + 1]);
    if (Number.isFinite(maxTimeRaw) && maxTimeRaw > 0) {
      const delayMs = Math.max(
        0,
        maxTimeRaw * 1000 - (Date.now() - processStartedAt),
      );
      setTimeout(() => exitWith(0), delayMs);
    }
  }

  const profileIndex = argv.indexOf("--profile");
  const profileValue = profileIndex === -1 ? undefined : argv[profileIndex + 1];
  if (scenario.createProfileDir !== false && profileValue !== undefined) {
    const profilesDir = process.env.OMP_VERIFY_PROFILES_DIR;
    if (profilesDir !== undefined && profilesDir.length > 0) {
      mkdirSync(join(profilesDir, profileValue, "agent"), { recursive: true });
    }
  }

  const modeIndex = argv.indexOf("--mode");
  const rpcMode = modeIndex !== -1 && argv[modeIndex + 1] === "rpc";
  if (!rpcMode) {
    const tui = scenario.tui;
    const initial = tui?.initial ?? ["fake omp ready"];
    for (const line of initial) {
      process.stdout.write(`${line}\n`);
    }
    const redrawEveryMs = tui?.redrawEveryMs;
    if (redrawEveryMs !== undefined && redrawEveryMs > 0) {
      let clock = 0;
      setInterval(() => {
        clock += 1;
        process.stdout.write(`clock: ${clock}\n`);
      }, redrawEveryMs);
    }
    const inputs = tui?.onInput ?? [];
    const printLines = (lines: string[]): void => {
      for (const line of lines) {
        process.stdout.write(`${line}\n`);
      }
    };
    let tuiBuffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      tuiBuffer += chunk;
      let newline = tuiBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = tuiBuffer.slice(0, newline);
        tuiBuffer = tuiBuffer.slice(newline + 1);
        if (line.length > 0) {
          record({ event: "stdin", line });
          for (const input of inputs) {
            if (!line.includes(input.match)) {
              continue;
            }
            if (input.delayMs !== undefined && input.delayMs > 0) {
              setTimeout(() => printLines(input.print), input.delayMs);
            } else {
              printLines(input.print);
            }
          }
        }
        newline = tuiBuffer.indexOf("\n");
      }
    });
    process.stdin.on("end", () => {
      exitWith(0);
    });
    return;
  }

  if (scenario.ready === false) {
    writeScenarioStderr(scenario);
    exitWith(scenario.exitCode ?? 1);
    return;
  }

  if (scenario.readyDelayMs !== undefined && scenario.readyDelayMs > 0) {
    await sleep(scenario.readyDelayMs);
  }
  writeScenarioStderr(scenario);
  const readyFrame: Record<string, unknown> = {
    ...DEFAULT_READY,
    ...(scenario.ready === undefined ? {} : scenario.ready),
  };
  writeFrame(readyFrame);

  const counts = new Map<string, number>();
  const chunkState = { sequence: 0 };
  const uiWaiters = new Map<string, Array<(command: Record<string, unknown>) => void>>();

  function writeChunked(frame: Record<string, unknown>, chunkBytes: number): void {
    const payload = Buffer.from(JSON.stringify(frame), "utf8");
    const size = Math.max(1, Math.floor(chunkBytes));
    const chunks: Buffer[] = [];
    if (payload.length === 0) {
      chunks.push(Buffer.alloc(0));
    } else {
      for (let offset = 0; offset < payload.length; offset += size) {
        chunks.push(payload.subarray(offset, offset + size));
      }
    }
    chunkState.sequence += 1;
    const chunkId = `rpc-${chunkState.sequence}`;
    chunks.forEach((chunk, index) => {
      writeFrame({
        type: "rpc_chunk",
        chunkId,
        index,
        count: chunks.length,
        byteLength: payload.length,
        data: chunk.toString("base64"),
      });
    });
  }

  async function runStep(step: FakeStep): Promise<void> {
    if ("frame" in step) {
      writeFrame(step.frame);
      return;
    }
    if ("chunked" in step) {
      writeChunked(step.chunked, step.chunkBytes);
      return;
    }
    if ("raw" in step) {
      process.stdout.write(step.raw.endsWith("\n") ? step.raw : `${step.raw}\n`);
      return;
    }
    if ("delayMs" in step) {
      await sleep(step.delayMs);
      return;
    }
    if ("exit" in step) {
      exitWith(step.exit);
      await new Promise<void>(() => {});
      return;
    }
    if ("awaitUiResponse" in step) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const list = uiWaiters.get(step.awaitUiResponse) ?? [];
      list.push(() => resolve());
      uiWaiters.set(step.awaitUiResponse, list);
      await promise;
    }
  }

  async function runSteps(steps: FakeStep[] | undefined): Promise<void> {
    if (steps === undefined) {
      return;
    }
    for (const step of steps) {
      await runStep(step);
    }
  }

  function pickResponse(
    type: string,
    callIndex: number,
  ): FakeResponse {
    const configured = scenario.responses?.[type];
    if (configured === undefined) {
      return {};
    }
    if (Array.isArray(configured)) {
      const entry = configured[Math.min(callIndex, configured.length - 1)];
      return entry ?? {};
    }
    return configured;
  }

  async function handleCommand(command: Record<string, unknown>): Promise<void> {
    const type = typeof command.type === "string" ? command.type : "";
    if (type === "extension_ui_response") {
      const id = typeof command.id === "string" ? command.id : "";
      const list = uiWaiters.get(id);
      if (list !== undefined) {
        uiWaiters.delete(id);
        for (const resolve of list) {
          resolve(command);
        }
      }
      return;
    }
    const callIndex = counts.get(type) ?? 0;
    counts.set(type, callIndex + 1);
    const responseSpec = pickResponse(type, callIndex);
    if (responseSpec.delayMs !== undefined && responseSpec.delayMs > 0) {
      await sleep(responseSpec.delayMs);
    }
    await runSteps(responseSpec.before);
    const success = responseSpec.success !== false;
    const response: Record<string, unknown> = {
      type: "response",
      command: type,
      success,
      ...(command.id === undefined ? {} : { id: command.id }),
    };
    if (success) {
      response.data = responseSpec.data === undefined ? null : responseSpec.data;
    } else {
      response.error = responseSpec.error ?? `${type} failed`;
    }
    writeFrame(response);
    await runSteps(responseSpec.then);
    if (type === "negotiate_protocol" && success) {
      await runSteps(scenario.startup);
    }
    if (type === "prompt" && scenario.onPrompt !== undefined && scenario.onPrompt.length > 0) {
      const steps = scenario.onPrompt[Math.min(callIndex, scenario.onPrompt.length - 1)];
      if (steps !== undefined) {
        const promptId = typeof command.id === "string" ? command.id : "";
        const replaced = steps.map((step) => replaceIdValue(step, promptId) as FakeStep);
        await runSteps(replaced);
      }
    }
  }

  let inputBuffer = "";
  let queue: Promise<void> = Promise.resolve();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    inputBuffer += chunk;
    let newline = inputBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = inputBuffer.slice(0, newline);
      inputBuffer = inputBuffer.slice(newline + 1);
      if (line.length > 0) {
        record({ event: "stdin", line });
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const command: Record<string, unknown> = { ...parsed };
          if (command.type === "extension_ui_response") {
            void handleCommand(command).catch(() => {});
          } else {
            queue = queue.then(() => handleCommand(command)).catch(() => {});
          }
        }
      }
      newline = inputBuffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    queue = queue.then(async () => {
      const onClose = scenario.onStdinClose;
      if (onClose !== undefined && "ignore" in onClose && onClose.ignore === true) {
        // Stdin EOF alone leaves no active handle; a long timer keeps the fake
        // process alive until the host signals its process group.
        setInterval(() => {}, 60000);
        return;
      }
      const exitCode = onClose !== undefined && "exitCode" in onClose ? onClose.exitCode : 0;
      const delayMs = onClose !== undefined && "delayMs" in onClose ? (onClose.delayMs ?? 0) : 0;
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      exitWith(exitCode);
    });
  });
}

await main();
