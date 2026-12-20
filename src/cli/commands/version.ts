import { register } from "../registry.ts";

register({
  path: ["version"],
  summary: "Print the omp-verify driver version.",
  options: [],
  examples: ["omp-verify version"],
  async run(_args, ctx) {
    return { version: ctx.version };
  },
});
