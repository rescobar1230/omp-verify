import { updateRunState } from "../../src/core/run-store.ts";

const [root, runId, baseArg, countArg, role] = process.argv.slice(2);
if (
  root === undefined ||
  runId === undefined ||
  baseArg === undefined ||
  countArg === undefined ||
  role === undefined
) {
  throw new Error("usage: state-writer <root> <runId> <basePid> <count> <role>");
}

const basePid = Number(baseArg);
const count = Number(countArg);
for (let index = 0; index < count; index++) {
  updateRunState(
    root,
    runId,
    (current) => ({
      ...current,
      pids: [
        ...current.pids,
        { pid: basePid + index, pgid: basePid + index, role },
      ],
    }),
    { timeoutMs: 120000 },
  );
}
