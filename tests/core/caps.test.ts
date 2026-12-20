import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyError } from "../../src/core/errors.ts";
import {
  BACKSTOP_GRACE_SEC,
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_TIME_SEC,
  capHit,
  nextBackstopDelayMs,
  resolveCaps,
  type Caps,
} from "../../src/drivers/omp/caps.ts";

const CONFIG_PATH = "/repo/.omp/skills/verify/config.json";

test("Story 9: resolveCaps defaults to USD 0.5 and 600 s with default sources", () => {
  const caps = resolveCaps({ maxCost: null, maxTime: null }, null);
  assert.deepEqual(caps, {
    maxCostUsd: 0.5,
    maxTimeSec: 600,
    source: { cost: "default", time: "default" },
  });
  assert.equal(DEFAULT_MAX_COST_USD, 0.5);
  assert.equal(DEFAULT_MAX_TIME_SEC, 600);
  assert.equal(BACKSTOP_GRACE_SEC, 30);
});

test("Story 9: resolveCaps prefers options, then config, then default and reports each source", () => {
  const config = { maxCostUsd: 1.25, maxTimeSec: 120, path: CONFIG_PATH };

  const bothOptions = resolveCaps(
    { maxCost: 0.25, maxTime: 90 },
    config,
  );
  assert.deepEqual(bothOptions, {
    maxCostUsd: 0.25,
    maxTimeSec: 90,
    source: { cost: "option", time: "option" },
  });

  const costOptionTimeConfig = resolveCaps(
    { maxCost: 0.25, maxTime: null },
    config,
  );
  assert.deepEqual(costOptionTimeConfig, {
    maxCostUsd: 0.25,
    maxTimeSec: 120,
    source: { cost: "option", time: "config" },
  });

  const costConfigTimeOption = resolveCaps(
    { maxCost: null, maxTime: 90 },
    config,
  );
  assert.deepEqual(costConfigTimeOption, {
    maxCostUsd: 1.25,
    maxTimeSec: 90,
    source: { cost: "config", time: "option" },
  });

  const configOnly = resolveCaps({ maxCost: null, maxTime: null }, config);
  assert.deepEqual(configOnly, {
    maxCostUsd: 1.25,
    maxTimeSec: 120,
    source: { cost: "config", time: "config" },
  });

  const configNull = resolveCaps({ maxCost: 0.75, maxTime: 60 }, null);
  assert.deepEqual(configNull, {
    maxCostUsd: 0.75,
    maxTimeSec: 60,
    source: { cost: "option", time: "option" },
  });
});

test("Story 14: resolveCaps rejects non-positive or non-finite options naming the option", () => {
  for (const bad of [0, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
    assert.throws(
      () => resolveCaps({ maxCost: bad, maxTime: null }, null),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.ok(
          error.message.includes("--max-cost"),
          `message must name --max-cost: ${error.message}`,
        );
        return true;
      },
      `maxCost ${String(bad)} must be rejected`,
    );
  }
  for (const bad of [0, -1, -600, Number.NaN, Number.POSITIVE_INFINITY, "600"]) {
    assert.throws(
      () => resolveCaps({ maxCost: null, maxTime: bad }, null),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.ok(
          error.message.includes("--max-time"),
          `message must name --max-time: ${error.message}`,
        );
        return true;
      },
      `maxTime ${String(bad)} must be rejected`,
    );
  }
});

test("Story 14: resolveCaps rejects non-positive config values naming the config path and key", () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1.25"]) {
    assert.throws(
      () =>
        resolveCaps(
          { maxCost: null, maxTime: null },
          { maxCostUsd: bad, maxTimeSec: 120, path: CONFIG_PATH },
        ),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.ok(
          error.message.includes(CONFIG_PATH),
          `message must name config path: ${error.message}`,
        );
        assert.ok(
          error.message.includes("launch.maxCostUsd"),
          `message must name launch.maxCostUsd: ${error.message}`,
        );
        return true;
      },
      `config maxCostUsd ${String(bad)} must be rejected`,
    );
  }
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "600"]) {
    assert.throws(
      () =>
        resolveCaps(
          { maxCost: null, maxTime: null },
          { maxCostUsd: 1.25, maxTimeSec: bad, path: CONFIG_PATH },
        ),
      (error: unknown) => {
        assert.ok(error instanceof VerifyError);
        assert.equal(error.code, "usage");
        assert.ok(
          error.message.includes(CONFIG_PATH),
          `message must name config path: ${error.message}`,
        );
        assert.ok(
          error.message.includes("launch.maxTimeSec"),
          `message must name launch.maxTimeSec: ${error.message}`,
        );
        return true;
      },
      `config maxTimeSec ${String(bad)} must be rejected`,
    );
  }
});

test("Story 14: resolveCaps validates config values even when options override them", () => {
  assert.throws(
    () =>
      resolveCaps(
        { maxCost: 1, maxTime: 60 },
        { maxCostUsd: 0, maxTimeSec: 120, path: CONFIG_PATH },
      ),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "usage");
      assert.ok(
        error.message.includes(CONFIG_PATH),
        `message must name config path: ${error.message}`,
      );
      assert.ok(
        error.message.includes("launch.maxCostUsd"),
        `message must name launch.maxCostUsd: ${error.message}`,
      );
      return true;
    },
  );
  assert.throws(
    () =>
      resolveCaps(
        { maxCost: 1, maxTime: 60 },
        { maxCostUsd: 1.25, maxTimeSec: -5, path: CONFIG_PATH },
      ),
    (error: unknown) => {
      assert.ok(error instanceof VerifyError);
      assert.equal(error.code, "usage");
      assert.ok(
        error.message.includes(CONFIG_PATH),
        `message must name config path: ${error.message}`,
      );
      assert.ok(
        error.message.includes("launch.maxTimeSec"),
        `message must name launch.maxTimeSec: ${error.message}`,
      );
      return true;
    },
  );
});

test("Story 9: nextBackstopDelayMs caps each backstop wait at Node's maximum timer delay", () => {
  const now = 1_000_000;
  assert.equal(nextBackstopDelayMs(now + 5000, now), 5000);
  assert.equal(nextBackstopDelayMs(now + 2147483647, now), 2147483647);
  assert.equal(nextBackstopDelayMs(now + 2147483648, now), 2147483647);
  assert.equal(nextBackstopDelayMs(now + 10 * 2147483647, now), 2147483647);
  assert.equal(nextBackstopDelayMs(now + 3000, now + 3000), 0);
  assert.equal(nextBackstopDelayMs(now + 3000, now + 4000), 0);
});

const CAPS: Caps = {
  maxCostUsd: 0.5,
  maxTimeSec: 600,
  source: { cost: "default", time: "default" },
};
const STARTED_AT = "2026-01-01T00:00:00.000Z";

test("Story 9: capHit classifies cost_cap prompt_result and elapsed maxTime as time", () => {
  assert.equal(
    capHit(
      { status: "error", error: { code: "cost_cap" } },
      null,
      STARTED_AT,
      CAPS,
    ),
    "cost",
  );
  assert.equal(
    capHit(
      null,
      { at: "2026-01-01T00:10:00.000Z" },
      STARTED_AT,
      CAPS,
    ),
    "time",
  );
  assert.equal(
    capHit(
      null,
      { at: "2026-01-01T00:11:00.000Z" },
      STARTED_AT,
      CAPS,
    ),
    "time",
  );
});

test("Story 9: capHit returns null for other error statuses and exits before maxTimeSec", () => {
  assert.equal(
    capHit({ status: "error", error: { code: "rate_limit" } }, { at: "2026-01-01T00:00:05.000Z" }, STARTED_AT, CAPS),
    null,
  );
  assert.equal(
    capHit({ status: "error" }, null, STARTED_AT, CAPS),
    null,
  );
  assert.equal(
    capHit({ status: "completed" }, { at: "2026-01-01T00:00:05.000Z" }, STARTED_AT, CAPS),
    null,
  );
  assert.equal(capHit(null, null, STARTED_AT, CAPS), null);
  assert.equal(
    capHit(null, { at: "2026-01-01T00:09:59.999Z" }, STARTED_AT, CAPS),
    null,
  );
});
