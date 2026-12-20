export const BASE_ALLOWLIST: readonly string[] = ["PATH", "LANG", "LC_ALL", "TERM", "TZ"];

export const SCRATCH_BOUND_ENV: readonly string[] = ["HOME", "TMPDIR"];

export function scrubEnv(
  source: NodeJS.ProcessEnv,
  opts: { home: string; tmpdir: string; pass: string[]; set: Record<string, string> },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASE_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  for (const name of opts.pass) {
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  for (const [name, value] of Object.entries(opts.set)) {
    env[name] = value;
  }
  env.HOME = opts.home;
  env.TMPDIR = opts.tmpdir;
  return env;
}
