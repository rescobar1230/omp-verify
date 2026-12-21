import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { canonicalPath } from "../../core/cleanup-plan.ts";
import type { RunState } from "../../core/run-store.ts";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
  fix?: string;
}

export interface SkillDiscovery {
  name: string;
  path: string;
  copiedTo: string;
  discovered: boolean | null;
}

export function describeUndiscovered(list: SkillDiscovery[]): string {
  return list
    .filter((skill) => skill.discovered !== true)
    .map((skill) => `${skill.name} at ${skill.copiedTo}`)
    .join(", ");
}

function nodeSatisfies(version: string, enginesNode: string): boolean {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (!Number.isFinite(major)) {
    return false;
  }
  const lowerMatch = enginesNode.match(/>=\s*(\d+)/);
  if (lowerMatch !== null) {
    const lower = Number.parseInt(lowerMatch[1] ?? "", 10);
    if (Number.isFinite(lower) && major < lower) {
      return false;
    }
  }
  const upperMatch = enginesNode.match(/<\s*(\d+)/);
  if (upperMatch !== null) {
    const upper = Number.parseInt(upperMatch[1] ?? "", 10);
    if (Number.isFinite(upper) && major >= upper) {
      return false;
    }
  }
  return true;
}

export async function hostChecks(
  ports: {
    ompVersion(
      bin: string,
    ): Promise<{ ok: true; version: string } | { ok: false; error: string }>;
    tmuxVersion(): Promise<string | null>;
    nodeVersion: string;
    enginesNode: string;
    ompBinIssue?: { detail: string; fix: string } | null;
  },
  bin: string | null,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  if (bin === null) {
    checks.push({
      name: "omp",
      ok: false,
      required: true,
      detail: ports.ompBinIssue?.detail ?? "omp binary not found",
      fix: ports.ompBinIssue?.fix ?? "pass --omp-bin <path> or install omp",
    });
  } else {
    const result = await ports.ompVersion(bin);
    if (result.ok) {
      checks.push({
        name: "omp",
        ok: true,
        required: true,
        detail: `${bin} --version: ${result.version}`,
      });
    } else {
      checks.push({
        name: "omp",
        ok: false,
        required: true,
        detail: result.error,
        fix: "pass --omp-bin <path> or install omp",
      });
    }
  }
  const nodeOk = nodeSatisfies(ports.nodeVersion, ports.enginesNode);
  checks.push({
    name: "node",
    ok: nodeOk,
    required: true,
    detail: nodeOk
      ? `node ${ports.nodeVersion} satisfies ${ports.enginesNode}`
      : `node ${ports.nodeVersion} does not satisfy ${ports.enginesNode}`,
    ...(nodeOk
      ? {}
      : {
          fix: `install Node ${ports.enginesNode} and put it first on PATH, or set OMP_VERIFY_NODE to its node binary`,
        }),
  });
  const tmux = await ports.tmuxVersion();
  checks.push({
    name: "tmux",
    ok: tmux !== null,
    required: false,
    detail: tmux ?? "tmux not found",
    ...(tmux === null ? { fix: "install tmux" } : {}),
  });
  return checks;
}

export function runChecks(
  state: RunState,
  live: {
    hostAlive: boolean;
    ompAlive: boolean;
    sessionFile: string | null;
    getState: { ok: boolean; detail: string } | null;
    skills: { list: SkillDiscovery[]; detail: string | null } | null;
  },
  profilesDir: string,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [
    {
      name: "host",
      ok: live.hostAlive,
      required: true,
      detail: live.hostAlive ? "alive" : "not alive",
      ...(live.hostAlive ? {} : { fix: "omp-verify omp launch" }),
    },
    {
      name: "omp",
      ok: live.ompAlive,
      required: true,
      detail: live.ompAlive ? "alive" : "not alive",
      ...(live.ompAlive ? {} : { fix: "omp-verify omp launch" }),
    },
  ];
  if (live.getState !== null) {
    checks.push({
      name: "get_state",
      ok: live.getState.ok,
      required: true,
      detail: live.getState.detail,
      ...(live.getState.ok
        ? {}
        : {
            fix: `omp-verify omp stop --run ${state.runId}, then omp-verify omp launch`,
          }),
    });
  }
  for (const extension of state.omp?.extensions ?? []) {
    const failedFix = `fix the extension at ${extension.path} and relaunch: omp-verify omp launch --extension ${extension.path}`;
    checks.push({
      name: `extension ${extension.path}`,
      ok: extension.loaded,
      required: true,
      detail: extension.loaded ? "loaded" : (extension.error ?? "failed to load"),
      ...(extension.loaded ? {} : { fix: failedFix }),
    });
  }
  const expectedProfile = join(profilesDir, `omp-verify-${state.runId}`);
  const profileExists = existsSync(expectedProfile);
  const profileOk = state.profile === expectedProfile && profileExists;
  const profileDetail =
    state.profile !== expectedProfile
      ? `recorded profile ${state.profile ?? "none"} is not ${expectedProfile}`
      : !profileExists
        ? `profile directory ${expectedProfile} does not exist`
        : `profile ${expectedProfile} exists`;
  checks.push({
    name: "profile",
    ok: profileOk,
    required: true,
    detail: profileDetail,
    ...(profileOk
      ? {}
      : {
          fix: `ensure the run profile exists at ${expectedProfile} or relaunch with omp-verify omp launch`,
        }),
  });
  if (live.sessionFile !== null) {
    const canonicalProfile = canonicalPath(expectedProfile);
    const canonicalSession = canonicalPath(live.sessionFile);
    const prefix = canonicalProfile.endsWith(sep)
      ? canonicalProfile
      : `${canonicalProfile}${sep}`;
    const inside = canonicalSession.startsWith(prefix);
    checks.push({
      name: "sessionFile",
      ok: inside,
      required: true,
      detail: inside
        ? `${live.sessionFile} is inside ${expectedProfile}`
        : `${live.sessionFile} is outside ${expectedProfile}`,
      ...(inside
        ? {}
        : { fix: `use a session file inside ${expectedProfile}` }),
    });
  }
  if (live.skills !== null) {
    const missing = live.skills.list.filter((skill) => skill.discovered !== true);
    const skillsOk = missing.length === 0;
    const detail = skillsOk
      ? `all ${live.skills.list.length} skills discovered`
      : (live.skills.detail ?? describeUndiscovered(live.skills.list));
    checks.push({
      name: "skills",
      ok: skillsOk,
      required: true,
      detail,
      ...(skillsOk
        ? {}
        : {
            fix: `check the SKILL.md frontmatter name and description of ${missing[0]?.path ?? ""}, then omp-verify omp stop --run ${state.runId} and omp-verify omp launch`,
          }),
    });
  }
  return checks;
}
