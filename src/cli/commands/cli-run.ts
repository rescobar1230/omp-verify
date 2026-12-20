import { register } from "../registry.ts";
import { runCliCommand } from "../../drivers/cli/run-command.ts";

register({
  path: ["cli", "run"],
  summary: "Run a command in a scratch directory and return its result as JSON.",
  acceptsPositionals: true,
  options: [
    {
      name: "--pty",
      type: "boolean",
      default: false,
      description: "Run the command in a pseudo-terminal via util-linux script",
    },
    {
      name: "--timeout",
      type: "number",
      default: 60,
      description: "Wall-clock deadline in seconds before the child process group is killed",
    },
    {
      name: "--env",
      type: "string[]",
      default: [],
      description: "Add a K=V variable to the child environment (repeatable)",
    },
    {
      name: "--pass-env",
      type: "string[]",
      default: [],
      description: "Pass through a caller environment variable by name (repeatable)",
    },
    {
      name: "--seed",
      type: "string",
      default: null,
      description: "Copy this directory into the run scratch directory before spawning",
    },
    {
      name: "--expect-exit",
      type: "number",
      default: null,
      description: "Fail with check_failed unless the command exits with this code",
    },
  ],
  examples: [
    "omp-verify cli run -- sh -c 'echo hi'",
    "omp-verify cli run --timeout 5 --seed ./fixture -- node script.js",
  ],
  async run(args, ctx) {
    const command = args.positionals;
    const pty = args.options["--pty"] === true;
    const timeoutSec = Number(args.options["--timeout"]);
    const env = (args.options["--env"] as string[] | undefined) ?? [];
    const passEnv = (args.options["--pass-env"] as string[] | undefined) ?? [];
    const seed = typeof args.options["--seed"] === "string" ? args.options["--seed"] : null;
    const expectExit =
      typeof args.options["--expect-exit"] === "number" ? args.options["--expect-exit"] : null;
    return await runCliCommand(
      { command, pty, timeoutSec, env, passEnv, seed, expectExit },
      ctx,
    );
  },
});
