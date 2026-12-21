import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DriveRecord, MaintainReport } from "../../src/core/maintain.ts";
import { skillFileHashes } from "../../src/drivers/repo/maintain-store.ts";
import { spawnCli, type OmpTestEnv } from "../helpers.ts";
import { makeGitFixtureRepo, type FixtureKind } from "./repos.ts";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(repo: string, args: string[]): string {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=omp-verify-test",
      "-c",
      "user.email=omp-verify-test@example.invalid",
      ...args,
    ],
    { cwd: repo, env: GIT_ENV, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

export interface SkillFixture {
  repo: string;
  skillDir: string;
  configPath: string;
  featuresDir: string;
}

export async function makeSkillFixture(
  testEnv: OmpTestEnv,
  kind: FixtureKind,
  repoName = "repo",
): Promise<SkillFixture> {
  const repo = makeGitFixtureRepo(kind, join(dirname(testEnv.home), repoName));
  const init = await spawnCli(["init"], { cwd: repo, env: testEnv.env });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const skillDir = join(repo, ".omp", "skills", "verify");
  return {
    repo,
    skillDir,
    configPath: join(skillDir, "config.json"),
    featuresDir: join(skillDir, "features"),
  };
}

export function commitSkill(repo: string, message = "verify skill"): void {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function skillFilesFromRepo(repoRoot: string): Record<string, string> {
  return skillFileHashes(repoRoot);
}

export function baseForRepo(repoRoot: string): {
  head: string;
  skillFiles: Record<string, string>;
} {
  return {
    head: git(repoRoot, ["rev-parse", "HEAD"]).trim(),
    skillFiles: skillFilesFromRepo(repoRoot),
  };
}

export interface DriveRecordInput extends Partial<DriveRecord> {
  feature: string;
  featureSha256: string;
  configSha256: string;
}

export function makeDriveRecord(input: DriveRecordInput): DriveRecord {
  return {
    feature: input.feature,
    at: input.at ?? "2026-12-20T23:31:23.000Z",
    ok: input.ok ?? true,
    failedPhase: input.failedPhase ?? null,
    failedStep: input.failedStep ?? null,
    failedCommand: input.failedCommand ?? null,
    doctor: input.doctor ?? [],
    runIds: input.runIds ?? [],
    evidenceDirs: input.evidenceDirs ?? [],
    featureSha256: input.featureSha256,
    configSha256: input.configSha256,
  };
}

export interface MaintainReportInput extends Partial<MaintainReport> {
  passId: string;
  repoRoot: string;
  configPath: string;
  mapDir: string;
  features: string[];
}

export function makeReport(input: MaintainReportInput): MaintainReport {
  const {
    passId,
    repoRoot,
    configPath,
    mapDir,
    features,
    createdAt,
    driverVersion,
    base,
    drives,
    doctorFailures,
    marks,
    outcome,
  } = input;
  return {
    passId,
    createdAt: createdAt ?? "2026-12-20T23:31:23.000Z",
    driverVersion: driverVersion ?? "0.1.0",
    repoRoot,
    configPath,
    mapDir,
    base: base ?? { head: "0".repeat(40), skillFiles: {} },
    features,
    drives: drives ?? [],
    doctorFailures: doctorFailures ?? 0,
    marks: marks ?? [],
    ...(outcome === undefined ? {} : { outcome }),
  };
}

export function writeFixtureReport(
  env: NodeJS.ProcessEnv,
  report: MaintainReport,
): string {
  const home = env.OMP_VERIFY_HOME;
  if (home === undefined || home.length === 0) {
    throw new Error("writeFixtureReport needs OMP_VERIFY_HOME");
  }
  const path = join(home, "maintain", report.passId, "report.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}

export function readFixtureReport(env: NodeJS.ProcessEnv, passId: string): MaintainReport {
  const home = env.OMP_VERIFY_HOME ?? "";
  return JSON.parse(
    readFileSync(join(home, "maintain", passId, "report.json"), "utf8"),
  ) as MaintainReport;
}

export function errorContext(error: Record<string, unknown>): Record<string, unknown> {
  const context = error.context;
  assert.ok(
    typeof context === "object" && context !== null && !Array.isArray(context),
    "error.context must be an object",
  );
  return context as Record<string, unknown>;
}

export function prSection(body: string, heading: string): string {
  const start = body.indexOf(`## ${heading}\n`);
  assert.ok(start >= 0, `missing section ${heading}:\n${body}`);
  const rest = body.slice(start + heading.length + 4);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

export function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const full = join(current, name);
      const stat = statSync(full);
      entries[rel] = `${stat.mtimeMs}:${stat.size}`;
      if (stat.isDirectory()) {
        walk(full, rel);
      }
    }
  };
  walk(root, "");
  return entries;
}
