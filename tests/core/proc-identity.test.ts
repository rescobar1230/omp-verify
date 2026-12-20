import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { groupAlive } from "../../src/drivers/process/proc-identity.ts";

test("Rule: groupAlive is true for a live detached group and false after it exits", async (t) => {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  const pid = child.pid;
  assert.ok(pid !== undefined, "spawned sleep must have a pid");
  const exited = Promise.withResolvers<void>();
  child.once("exit", () => exited.resolve());
  t.after(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Group already gone.
    }
  });

  assert.equal(groupAlive(pid), true);

  process.kill(-pid, "SIGKILL");
  await exited.promise;
  assert.equal(groupAlive(pid), false);
});
