export function newRunId(now: Date, randomHex: () => string): string {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const hex = randomHex().toLowerCase().slice(0, 6).padEnd(6, "0");
  return `ov-${stamp}-${hex}`;
}
