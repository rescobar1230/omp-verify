export interface SettleResult {
  settled: boolean;
  text: string;
  captures: number;
  elapsedMs: number;
}

export async function waitForStableScreen(
  capture: () => string,
  opts: { settleMs: number; timeoutMs: number; until?: (text: string) => boolean },
  clock?: { now(): number; sleep(ms: number): Promise<void> },
): Promise<SettleResult> {
  const now = clock?.now ?? (() => Date.now());
  const sleep =
    clock?.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const startedAt = now();
  let previous: string | null = null;
  let previousAt: number | null = null;
  let captures = 0;
  while (true) {
    const text = capture();
    captures += 1;
    const at = now();
    const spacedEnough = previousAt !== null && at - previousAt >= opts.settleMs;
    if (
      previous !== null &&
      spacedEnough &&
      text === previous &&
      (opts.until === undefined || opts.until(text))
    ) {
      return { settled: true, text, captures, elapsedMs: at - startedAt };
    }
    const elapsed = at - startedAt;
    if (elapsed >= opts.timeoutMs) {
      return { settled: false, text, captures, elapsedMs: elapsed };
    }
    const sleepMs = Math.min(opts.settleMs, opts.timeoutMs - elapsed);
    await sleep(sleepMs);
    previous = text;
    previousAt = at;
  }
}
