import { relative, sep } from "node:path";
import type { RepoConfig } from "./config.ts";
import { VerifyError } from "./errors.ts";
import type { FeatureFile } from "./feature-map.ts";
import { planProof, type PlannedPhase, type ProofPhase } from "./proof.ts";
import { newRunId } from "./run-id.ts";
import { isValidRunId } from "./run-store.ts";

export type DoctorWhen = "before-first-drive" | "after-failed-drive";

export interface DoctorResult {
  at: string;
  when: DoctorWhen;
  ok: boolean;
  detail: string;
  runId: string | null;
}

export interface DriveRecord {
  feature: string;
  at: string;
  ok: boolean;
  failedPhase: ProofPhase | null;
  failedStep: { n: number; action: string; command: string[]; error: string } | null;
  failedCommand: { argv: string[]; error: string } | null;
  doctor: DoctorResult[];
  runIds: string[];
  evidenceDirs: string[];
  featureSha256: string;
  configSha256: string;
}

export interface MaintainReport {
  passId: string;
  createdAt: string;
  driverVersion: string;
  repoRoot: string;
  configPath: string;
  mapDir: string;
  base: { head: string; skillFiles: Record<string, string> };
  features: string[];
  drives: DriveRecord[];
  doctorFailures: number;
  marks: Mark[];
  outcome?: { at: string; outcome: Outcome; reasons: OutcomeReason[] };
}

export type Outcome = "clean" | "changed" | "blocked";

export type BlockedCode =
  | "doctor"
  | "regression"
  | "regression-map-edited"
  | "product-code"
  | "not-driven"
  | "stale-drive"
  | "unresolved"
  | "drift-unnoted"
  | "map-check";

export interface OutcomeReason {
  code: BlockedCode;
  feature?: string;
  message: string;
}

export interface OutcomeInput {
  report: MaintainReport;
  currentFeatures: Array<{ id: string; file: FeatureFile; sha256: string }>;
  configSha256: string;
  skillFiles: Record<string, string>;
  productChanges: string[];
  mapCheckOk: boolean;
}

export interface OutcomeDecision {
  outcome: Outcome;
  reasons: OutcomeReason[];
  skillChanges: string[];
  verifiedUnreachable: Array<{
    feature: string;
    prerequisite: string;
    route: UnreachableRoute;
    evidenceDirs: string[];
  }>;
  drift: Array<{ feature: string; note: string }>;
  regressions: Array<{ feature: string; note: string; evidenceDirs: string[] }>;
}

export type Mark =
  | { feature: string; at: string; kind: "drift"; note: string; driveAt: string | null }
  | { feature: string; at: string; kind: "regression"; note: string; driveAt: string }
  | {
      feature: string;
      at: string;
      kind: "unreachable";
      prerequisite: string;
      route: UnreachableRoute;
      driveAt: string;
    };

export interface UnreachableRoute {
  phase: ProofPhase;
  step: number | null;
  command: string[];
  error: string;
}

export function newPassId(now: Date, randomHex: () => string): string {
  return `mv-${newRunId(now, randomHex).slice(3)}`;
}

export function isValidPassId(passId: string): boolean {
  return passId.startsWith("mv-") && isValidRunId(passId.slice(3));
}

export function planMaintain(input: {
  config: RepoConfig;
  features: FeatureFile[];
  selected: string[] | null;
  ompBin: string | null;
  valueOptions: ReadonlySet<string>;
}): Array<{ feature: string; phases: PlannedPhase[] }> {
  const planned = input.features.map((feature) => ({
    feature: feature.id,
    phases: planProof({
      config: input.config,
      feature,
      ompBin: input.ompBin,
      valueOptions: input.valueOptions,
    }),
  }));
  if (input.selected === null) {
    return planned;
  }
  const selected = new Set(input.selected);
  return planned.filter((entry) => selected.has(entry.feature));
}

export function phasesAfterFailedDrive(
  planned: PlannedPhase[],
  failedPhase: ProofPhase,
): PlannedPhase[] {
  if (failedPhase !== "drive") {
    return [];
  }
  return planned.filter((phase) => phase.phase === "doctor");
}

export function latestDrive(report: MaintainReport, feature: string): DriveRecord | null {
  for (let index = report.drives.length - 1; index >= 0; index -= 1) {
    const drive = report.drives[index];
    if (drive !== undefined && drive.feature === feature) {
      return drive;
    }
  }
  return null;
}

export function currentMarks(report: MaintainReport, feature: string): Mark[] {
  const latest = latestDrive(report, feature);
  return report.marks.filter((mark) => {
    if (mark.feature !== feature) {
      return false;
    }
    if (mark.kind === "drift") {
      return true;
    }
    return latest !== null && mark.driveAt === latest.at;
  });
}

function assertUnreachablePrerequisite(
  report: MaintainReport,
  feature: { id: string; file: FeatureFile; sha256: string },
  configSha256: string,
  prerequisite: string,
): DriveRecord {
  if (prerequisite.trim().length === 0) {
    throw new VerifyError(
      "usage",
      "verified-unreachable needs the missing prerequisite",
      "omp-verify maintain mark --help",
    );
  }
  const runFix = `omp-verify maintain run --pass ${report.passId} --feature ${feature.id}`;
  const latest = latestDrive(report, feature.id);
  if (latest === null || latest.ok) {
    throw new VerifyError(
      "check_failed",
      `verified-unreachable needs a failed attempt of ${feature.id} in this pass`,
      runFix,
    );
  }
  if (latest.featureSha256 !== feature.sha256 || latest.configSha256 !== configSha256) {
    throw new VerifyError(
      "check_failed",
      `${feature.id} changed after its last drive`,
      runFix,
    );
  }
  const wanted = prerequisite.trim().toLowerCase();
  const preconditionsText = feature.file.preconditions.join("\n").toLowerCase();
  const gotchasText = (feature.file.sections["Gotchas"]?.body ?? []).join("\n").toLowerCase();
  if (!preconditionsText.includes(wanted) && !gotchasText.includes(wanted)) {
    throw new VerifyError(
      "check_failed",
      "The map omits the prerequisite: that is drift",
      `add the prerequisite to the Gotchas of features/${feature.id}.md, then omp-verify maintain run --pass ${report.passId} --feature ${feature.id}`,
    );
  }
  return latest;
}

function routeFor(
  report: MaintainReport,
  feature: { id: string },
  latest: DriveRecord,
): UnreachableRoute {
  const runFix = `omp-verify maintain run --pass ${report.passId} --feature ${feature.id}`;
  if (latest.failedPhase === null) {
    throw new VerifyError(
      "precondition",
      `Drive record for ${feature.id} has no failed phase`,
      runFix,
    );
  }
  const failedStep = latest.failedStep;
  const failedCommand = latest.failedCommand;
  if (failedStep !== null) {
    return {
      phase: latest.failedPhase,
      step: failedStep.n,
      command: [...failedStep.command],
      error: failedStep.error,
    };
  }
  if (failedCommand !== null) {
    return {
      phase: latest.failedPhase,
      step: null,
      command: [...failedCommand.argv],
      error: failedCommand.error,
    };
  }
  throw new VerifyError(
    "precondition",
    `Drive record for ${feature.id} has no failed command`,
    runFix,
  );
}

export function checkMark(input: {
  report: MaintainReport;
  feature: { id: string; file: FeatureFile; sha256: string };
  configSha256: string;
  request:
    | { kind: "drift"; note: string }
    | { kind: "regression"; note: string }
    | { kind: "unreachable"; prerequisite: string };
  now: string;
}): Mark {
  const { report, feature, now } = input;
  const request = input.request;
  switch (request.kind) {
    case "drift": {
      if (request.note.trim().length === 0) {
        throw new VerifyError(
          "usage",
          "A drift mark needs a non-empty --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      const latest = latestDrive(report, feature.id);
      return {
        feature: feature.id,
        at: now,
        kind: "drift",
        note: request.note,
        driveAt: latest === null ? null : latest.at,
      };
    }
    case "regression": {
      if (request.note.trim().length === 0) {
        throw new VerifyError(
          "usage",
          "A regression mark needs a non-empty --note <text>",
          "omp-verify maintain mark --help",
        );
      }
      const latest = latestDrive(report, feature.id);
      if (latest === null || latest.ok) {
        throw new VerifyError(
          "check_failed",
          `A regression needs a failed drive of ${feature.id} in this pass`,
          `omp-verify maintain run --pass ${report.passId} --feature ${feature.id}`,
        );
      }
      return {
        feature: feature.id,
        at: now,
        kind: "regression",
        note: request.note,
        driveAt: latest.at,
      };
    }
    case "unreachable": {
      const latest = assertUnreachablePrerequisite(
        report,
        feature,
        input.configSha256,
        request.prerequisite,
      );
      return {
        feature: feature.id,
        at: now,
        kind: "unreachable",
        prerequisite: request.prerequisite,
        route: routeFor(report, feature, latest),
        driveAt: latest.at,
      };
    }
    default: {
      const exhaustive: never = request;
      throw new VerifyError(
        "precondition",
        `Unsupported mark request: ${JSON.stringify(exhaustive)}`,
        `omp-verify maintain run --pass ${report.passId}`,
      );
    }
  }
}

function featurePath(report: MaintainReport, featureId: string): string {
  const dir = relative(report.repoRoot, report.mapDir).split(sep).join("/");
  return dir.length === 0 ? `${featureId}.md` : `${dir}/${featureId}.md`;
}

function featureIdForMapPath(mapDirRel: string, path: string): string | null {
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash);
  const base = slash === -1 ? path : path.slice(slash + 1);
  if (dir !== mapDirRel || !base.endsWith(".md") || base === "README.md") {
    return null;
  }
  return base.slice(0, -3);
}

function orderedFeatureIds(
  report: MaintainReport,
  currentFeatures: Array<{ id: string }>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  for (const feature of currentFeatures) {
    add(feature.id);
  }
  for (const mark of report.marks) {
    add(mark.feature);
  }
  for (const drive of report.drives) {
    add(drive.feature);
  }
  return ids;
}

function lastOf<T>(items: T[]): T | null {
  return items.length === 0 ? null : (items[items.length - 1] as T);
}

function productCodeMessage(paths: string[]): string {
  const named = paths.slice(0, 10).join(", ");
  const extra = paths.length > 10 ? ` (and ${paths.length - 10} more)` : "";
  return `Product files changed outside .omp/skills/verify/: ${named}${extra}`;
}

export function decideOutcome(input: OutcomeInput): OutcomeDecision {
  const { report, currentFeatures, configSha256, skillFiles, productChanges } = input;
  const baseFiles = report.base.skillFiles;
  const allSkillPaths = new Set([...Object.keys(baseFiles), ...Object.keys(skillFiles)]);
  const skillChanges = [...allSkillPaths]
    .filter((path) => baseFiles[path] !== skillFiles[path])
    .sort();

  const featureIds = orderedFeatureIds(report, currentFeatures);
  const latestByFeature = new Map<string, DriveRecord | null>();
  const marksByFeature = new Map<string, Mark[]>();
  for (const id of featureIds) {
    latestByFeature.set(id, latestDrive(report, id));
    marksByFeature.set(id, currentMarks(report, id));
  }

  const drift: OutcomeDecision["drift"] = [];
  const regressions: OutcomeDecision["regressions"] = [];
  const verifiedUnreachable: OutcomeDecision["verifiedUnreachable"] = [];
  for (const id of featureIds) {
    const marks = marksByFeature.get(id) ?? [];
    for (const mark of marks) {
      switch (mark.kind) {
        case "drift":
          drift.push({ feature: mark.feature, note: mark.note });
          break;
        case "regression":
          regressions.push({
            feature: mark.feature,
            note: mark.note,
            evidenceDirs: [...(latestByFeature.get(id)?.evidenceDirs ?? [])],
          });
          break;
        case "unreachable":
          break;
        default: {
          const exhaustive: never = mark;
          return exhaustive;
        }
      }
    }
    const unreachable = lastOf(marks.filter((mark) => mark.kind === "unreachable"));
    if (unreachable !== undefined && unreachable !== null) {
      verifiedUnreachable.push({
        feature: unreachable.feature,
        prerequisite: unreachable.prerequisite,
        route: unreachable.route,
        evidenceDirs: [...(latestByFeature.get(id)?.evidenceDirs ?? [])],
      });
    }
  }

  const reasons: OutcomeReason[] = [];
  if (report.doctorFailures >= 2) {
    reasons.push({ code: "doctor", message: "doctor failed twice in this pass" });
  }

  const regressionEntries: Array<{ id: string; note: string; evidenceDirs: string[] }> = [];
  for (const id of featureIds) {
    const marks = marksByFeature.get(id) ?? [];
    const regressionMark = lastOf(marks.filter((mark) => mark.kind === "regression"));
    if (regressionMark !== undefined && regressionMark !== null) {
      regressionEntries.push({
        id,
        note: regressionMark.note,
        evidenceDirs: latestByFeature.get(id)?.evidenceDirs ?? [],
      });
    }
  }
  for (const entry of regressionEntries) {
    const evidence = entry.evidenceDirs.length === 0 ? "none" : entry.evidenceDirs.join(", ");
    reasons.push({
      code: "regression",
      feature: entry.id,
      message: `Feature ${entry.id} is a product regression: ${entry.note} (evidence: ${evidence})`,
    });
  }
  for (const entry of regressionEntries) {
    const path = featurePath(report, entry.id);
    if (skillChanges.includes(path)) {
      reasons.push({
        code: "regression-map-edited",
        feature: entry.id,
        message: `Regression feature ${entry.id} had its map file edited: ${path}`,
      });
    }
  }
  if (productChanges.length > 0) {
    reasons.push({ code: "product-code", message: productCodeMessage(productChanges) });
  }
  for (const feature of currentFeatures) {
    if (latestByFeature.get(feature.id) === null) {
      reasons.push({
        code: "not-driven",
        feature: feature.id,
        message: `Feature ${feature.id} was not driven in this pass`,
      });
    }
  }
  const currentIdSet = new Set(currentFeatures.map((feature) => feature.id));
  const mapDirRel = relative(report.repoRoot, report.mapDir).split(sep).join("/");
  const notDrivenIds: string[] = [];
  const notDrivenSeen = new Set<string>();
  for (const id of featureIds) {
    if (currentIdSet.has(id) || notDrivenSeen.has(id)) {
      continue;
    }
    const path = featurePath(report, id);
    if (!skillChanges.includes(path) || skillFiles[path] !== undefined) {
      continue;
    }
    if (latestByFeature.get(id) !== null) {
      continue;
    }
    notDrivenIds.push(id);
    notDrivenSeen.add(id);
  }
  for (const path of skillChanges) {
    const id = featureIdForMapPath(mapDirRel, path);
    if (id === null || currentIdSet.has(id) || notDrivenSeen.has(id)) {
      continue;
    }
    if (featurePath(report, id) !== path || skillFiles[path] !== undefined) {
      continue;
    }
    if (latestDrive(report, id) !== null) {
      continue;
    }
    notDrivenIds.push(id);
    notDrivenSeen.add(id);
  }
  for (const id of notDrivenIds) {
    reasons.push({
      code: "not-driven",
      feature: id,
      message: `Feature ${id} was not driven in this pass`,
    });
  }
  const currentShaById = new Map(currentFeatures.map((feature) => [feature.id, feature.sha256]));
  for (const id of featureIds) {
    const latest = latestByFeature.get(id);
    if (latest === undefined || latest === null) {
      continue;
    }
    const currentSha = currentShaById.get(id);
    const diskSha =
      currentSha === undefined ? skillFiles[featurePath(report, id)] : currentSha;
    if (latest.featureSha256 !== diskSha || latest.configSha256 !== configSha256) {
      reasons.push({
        code: "stale-drive",
        feature: id,
        message: `Feature ${id} changed after its last drive`,
      });
    }
  }
  for (const feature of currentFeatures) {
    const latest = latestByFeature.get(feature.id) ?? null;
    const marks = marksByFeature.get(feature.id) ?? [];
    if (
      latest !== null &&
      !latest.ok &&
      !marks.some((mark) => mark.kind === "regression") &&
      !marks.some((mark) => mark.kind === "unreachable")
    ) {
      reasons.push({
        code: "unresolved",
        feature: feature.id,
        message: `Failed drive of feature ${feature.id} has no current regression or unreachable mark`,
      });
    }
  }
  for (const path of skillChanges) {
    const id = featureIdForMapPath(mapDirRel, path);
    if (id === null) {
      continue;
    }
    const marks = marksByFeature.get(id) ?? currentMarks(report, id);
    if (!marks.some((mark) => mark.kind === "drift")) {
      reasons.push({
        code: "drift-unnoted",
        feature: id,
        message: `Feature file ${path} changed without a drift mark for ${id}`,
      });
    }
  }
  if (!input.mapCheckOk) {
    reasons.push({ code: "map-check", message: "Feature map failed map check" });
  }

  let outcome: Outcome;
  if (reasons.length > 0) {
    outcome = "blocked";
  } else if (skillChanges.length > 0) {
    outcome = "changed";
  } else {
    outcome = "clean";
  }
  return {
    outcome,
    reasons,
    skillChanges,
    verifiedUnreachable,
    drift,
    regressions,
  };
}

export function renderPrBody(report: MaintainReport, decision: OutcomeDecision): string {
  const lines: string[] = [
    `# verify skill: maintain pass ${report.passId}`,
    "",
    "## Changed files",
    "",
  ];
  if (decision.skillChanges.length === 0) {
    lines.push("- (none)");
  } else {
    for (const path of decision.skillChanges) {
      lines.push(`- ${path}`);
    }
  }
  lines.push("", "## Drift notes", "");
  if (decision.drift.length === 0) {
    lines.push("- (none)");
  } else {
    for (const entry of decision.drift) {
      lines.push(`- ${entry.feature}: ${entry.note}`);
    }
  }
  const featureIds: string[] = [];
  for (const id of [
    ...report.features,
    ...report.drives.map((drive) => drive.feature),
    ...report.marks.map((mark) => mark.feature),
  ]) {
    if (!featureIds.includes(id)) {
      featureIds.push(id);
    }
  }
  lines.push("", "## Proven changes", "");
  const proven: string[] = [];
  const attempted: string[] = [];
  for (const path of decision.skillChanges) {
    for (const id of featureIds) {
      if (featurePath(report, id) !== path) {
        continue;
      }
      const latest = latestDrive(report, id);
      const runs =
        latest === null || latest.runIds.length === 0 ? "none" : latest.runIds.join(", ");
      const evidence =
        latest === null || latest.evidenceDirs.length === 0
          ? "none"
          : latest.evidenceDirs.join(", ");
      if (latest !== null && latest.ok) {
        proven.push(`- ${path}: passing runs ${runs}; evidence ${evidence}`);
      } else if (
        latest !== null &&
        currentMarks(report, id).some((mark) => mark.kind === "unreachable")
      ) {
        attempted.push(
          `- ${path}: verified-unreachable; attempted runs ${runs}; evidence ${evidence}`,
        );
      }
      break;
    }
  }
  if (proven.length === 0) {
    lines.push("- (none)");
  } else {
    lines.push(...proven);
  }
  lines.push("", "## Attempted, verified unreachable", "");
  if (attempted.length === 0) {
    lines.push("- (none)");
  } else {
    lines.push(...attempted);
  }
  lines.push("", "## Verified unreachable", "");
  if (decision.verifiedUnreachable.length === 0) {
    lines.push("- (none)");
  } else {
    for (const entry of decision.verifiedUnreachable) {
      const step = entry.route.step === null ? "none" : String(entry.route.step);
      lines.push(
        `- ${entry.feature}: prerequisite ${JSON.stringify(entry.prerequisite)}; route phase ${entry.route.phase}, step ${step}, command ${JSON.stringify(entry.route.command.join(" "))}, error ${JSON.stringify(entry.route.error)}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
