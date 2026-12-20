import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE_ALLOWLIST, scrubEnv } from "../../src/core/env-allowlist.ts";

test("Rule: scrubEnv keeps only allowlist, HOME/TMPDIR, passed and set variables", () => {
  assert.deepEqual([...BASE_ALLOWLIST], ["PATH", "LANG", "LC_ALL", "TERM", "TZ"]);

  const source: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    TERM: "xterm-256color",
    TZ: "UTC",
    SECRET: "leak",
    OV_SECRET: "1",
  };
  const scrubbed = scrubEnv(source, {
    home: "/runs/ov-1/scratch",
    tmpdir: "/runs/ov-1/scratch",
    pass: ["OV_SECRET", "MISSING_VAR"],
    set: { CUSTOM: "abc" },
  });

  assert.deepEqual(Object.keys(scrubbed).sort(), [
    "CUSTOM",
    "HOME",
    "OV_SECRET",
    "PATH",
    "TERM",
    "TMPDIR",
    "TZ",
  ]);
  assert.equal(scrubbed.PATH, "/usr/bin:/bin");
  assert.equal(scrubbed.TERM, "xterm-256color");
  assert.equal(scrubbed.TZ, "UTC");
  assert.equal(scrubbed.HOME, "/runs/ov-1/scratch");
  assert.equal(scrubbed.TMPDIR, "/runs/ov-1/scratch");
  assert.equal(scrubbed.OV_SECRET, "1");
  assert.equal(scrubbed.CUSTOM, "abc");
  assert.ok(!Object.hasOwn(scrubbed, "LANG"));
  assert.ok(!Object.hasOwn(scrubbed, "LC_ALL"));
  assert.ok(!Object.hasOwn(scrubbed, "SECRET"));
  assert.ok(!Object.hasOwn(scrubbed, "MISSING_VAR"));
});
