export const FEATURE_SECTIONS = [
  "Sub-features",
  "How to get to it (user POV)",
  "Driving it with omp-verify",
  "Gotchas",
] as const;

export type MapRule =
  | "map-empty"
  | "index-missing"
  | "index-dead"
  | "index-duplicate"
  | "file-name"
  | "h1-missing"
  | "summary-missing"
  | "h2-sections"
  | "section-empty"
  | "subfeatures-bullets"
  | "preconditions-first"
  | "steps-missing"
  | "step-label"
  | "step-order"
  | "step-command"
  | "step-placeholder"
  | "step-result";

export interface MapProblem {
  rule: MapRule;
  line: number;
  message: string;
}

export interface DriveStep {
  n: number;
  action: string;
  command: string;
  argv: string[];
  result: string;
  line: number;
}

type SplitOutcome =
  | { ok: true; argv: string[] }
  | { ok: false; kind: "command" | "placeholder"; message: string };

const PLACEHOLDERS: Record<string, true> = { "run-id": true, repo: true };
const FORBIDDEN_UNQUOTED = "$`|;&>";

function splitCommandInternal(command: string): SplitOutcome {
  const argv: string[] = [];
  let word = "";
  let inWord = false;
  let index = 0;

  while (index < command.length) {
    const character = command[index] ?? "";
    if (/\s/.test(character)) {
      if (inWord) {
        argv.push(word);
        word = "";
        inWord = false;
      }
      index += 1;
      continue;
    }
    inWord = true;
    if (character === "'") {
      const end = command.indexOf("'", index + 1);
      if (end === -1) {
        return { ok: false, kind: "command", message: "Unclosed single quote '" };
      }
      word += command.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (character === '"') {
      let cursor = index + 1;
      let closed = false;
      while (cursor < command.length) {
        const inner = command[cursor] ?? "";
        if (inner === "\\") {
          const next = command[cursor + 1];
          if (next === '"' || next === "\\") {
            word += next;
            cursor += 2;
            continue;
          }
          word += inner;
          cursor += 1;
          continue;
        }
        if (inner === '"') {
          closed = true;
          cursor += 1;
          break;
        }
        word += inner;
        cursor += 1;
      }
      if (!closed) {
        return { ok: false, kind: "command", message: 'Unclosed double quote "' };
      }
      index = cursor;
      continue;
    }
    if (character === "<") {
      const rest = command.slice(index);
      const match = /^<([^\s<>]+)>/.exec(rest);
      if (!match) {
        return {
          ok: false,
          kind: "command",
          message:
            "Unquoted character < is not part of a placeholder; only <run-id> and <repo> are allowed",
        };
      }
      const name = match[1] ?? "";
      if (PLACEHOLDERS[name] !== true) {
        return {
          ok: false,
          kind: "placeholder",
          message: `Unknown placeholder <${name}>; only <run-id> and <repo> are allowed`,
        };
      }
      word += match[0];
      index += match[0].length;
      continue;
    }
    if (FORBIDDEN_UNQUOTED.includes(character)) {
      return {
        ok: false,
        kind: "command",
        message: `Unquoted character ${character} is not allowed (no expansion or shell operators)`,
      };
    }
    word += character;
    index += 1;
  }
  if (inWord) {
    argv.push(word);
  }
  return { ok: true, argv };
}

export function splitCommand(
  command: string,
): { ok: true; argv: string[] } | { ok: false; message: string } {
  const outcome = splitCommandInternal(command);
  if (outcome.ok) {
    return outcome;
  }
  return { ok: false, message: outcome.message };
}

export interface FeatureFile {
  file: string;
  id: string;
  title: string | null;
  summary: string | null;
  sections: Record<
    (typeof FEATURE_SECTIONS)[number],
    { line: number; body: string[] } | undefined
  >;
  preconditions: string[];
  steps: DriveStep[];
  problems: MapProblem[];
}

export interface MapFiles {
  index: string | null;
  features: Array<{ file: string; text: string }>;
}

export interface MapCheck {
  index: { path: "README.md"; ok: boolean; problems: MapProblem[] };
  features: Array<{
    file: string;
    id: string;
    title: string | null;
    ok: boolean;
    problems: MapProblem[];
  }>;
  ok: boolean;
}

export interface ScannedLine {
  text: string;
  line: number;
  inFence: boolean;
}

export function scanLines(lines: string[]): ScannedLine[] {
  const scanned: ScannedLine[] = [];
  let fence: { char: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index] ?? "";
    const trimmedStart = text.trimStart();
    let inFence = fence !== null;
    if (fence === null) {
      const opening = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (opening) {
        const marker = opening[1] ?? "";
        fence = { char: marker[0] ?? "`", length: marker.length };
        inFence = true;
      }
    } else {
      const closing = /^(`{3,}|~{3,})\s*$/.exec(trimmedStart);
      if (
        closing &&
        (closing[1]?.[0] ?? "") === fence.char &&
        (closing[1]?.length ?? 0) >= fence.length
      ) {
        fence = null;
      }
      inFence = true;
    }
    scanned.push({ text, line: index + 1, inFence });
  }
  return scanned;
}

export function parseFeatureFile(file: string, text: string): FeatureFile {
  const lines = text.split(/\r?\n/);
  const scanned = scanLines(lines);
  const id = file.endsWith(".md") ? file.slice(0, -3) : file;
  const problems: MapProblem[] = [];
  if (!/^[a-z0-9-]+$/.test(id)) {
    problems.push({
      rule: "file-name",
      line: 1,
      message: `Feature file name "${file}" must be lower-case [a-z0-9-]+.md`,
    });
  }

  const firstLine = (lines[0] ?? "").trim();
  const h1 = /^#\s+(\S.*)$/.exec(firstLine);
  const title = h1 ? (h1[1] ?? "").trim() : null;
  if (title === null) {
    problems.push({
      rule: "h1-missing",
      line: 1,
      message: "Line 1 must be an H1 heading (# <title>)",
    });
  }

  const headings: Array<{ level: number; name: string; line: number }> = [];
  for (const entry of scanned) {
    if (entry.inFence) {
      continue;
    }
    const match = /^\s{0,3}(#{1,6})\s+(\S.*?)\s*$/.exec(entry.text);
    if (match) {
      headings.push({
        level: (match[1] ?? "").length,
        name: (match[2] ?? "").trim(),
        line: entry.line,
      });
    }
  }
  const h2s = headings.filter((heading) => heading.level === 2);

  const firstH2Line = h2s[0]?.line ?? lines.length + 1;
  let summary: string | null = null;
  for (let lineNumber = 2; lineNumber < firstH2Line; lineNumber += 1) {
    const entry = scanned[lineNumber - 1];
    if (!entry || entry.text.trim().length === 0) {
      continue;
    }
    const isHeading =
      !entry.inFence && /^\s{0,3}#{1,6}\s+\S/.test(entry.text);
    if (!isHeading) {
      summary = entry.text.trim();
      break;
    }
  }
  if (summary === null) {
    problems.push({
      rule: "summary-missing",
      line: lines.length >= 2 ? 2 : 1,
      message: "Add a non-blank summary line between the H1 and the first H2",
    });
  }

  const expectedNames = FEATURE_SECTIONS as readonly string[];
  const foundNames = h2s.map((heading) => heading.name);
  let mismatchIndex = -1;
  for (let index = 0; index < Math.max(expectedNames.length, foundNames.length); index += 1) {
    if (expectedNames[index] !== foundNames[index]) {
      mismatchIndex = index;
      break;
    }
  }
  if (mismatchIndex !== -1) {
    problems.push({
      rule: "h2-sections",
      line: h2s[mismatchIndex]?.line ?? 1,
      message: `Expected H2 sections [${expectedNames.join(", ")}]; found [${foundNames.join(", ")}]`,
    });
  }

  const sections: FeatureFile["sections"] = {
    "Sub-features": undefined,
    "How to get to it (user POV)": undefined,
    "Driving it with omp-verify": undefined,
    Gotchas: undefined,
  };
  for (const sectionName of FEATURE_SECTIONS) {
    const headingIndex = h2s.findIndex((heading) => heading.name === sectionName);
    if (headingIndex === -1) {
      continue;
    }
    const heading = h2s[headingIndex];
    if (!heading) {
      continue;
    }
    const nextLine = h2s[headingIndex + 1]?.line ?? lines.length + 1;
    const body = lines.slice(heading.line, nextLine - 1);
    sections[sectionName] = { line: heading.line, body };
    if (!body.some((entry) => entry.trim().length > 0)) {
      problems.push({
        rule: "section-empty",
        line: heading.line,
        message: `Section "${sectionName}" has no content`,
      });
    }
  }

  const preconditions: string[] = [];
  const steps: DriveStep[] = [];

  const subfeatures = sections["Sub-features"];
  if (subfeatures) {
    const hasBullet = subfeatures.body.some((text, index) => {
      const lineNumber = subfeatures.line + 1 + index;
      const scannedLine = scanned[lineNumber - 1];
      return (
        scannedLine !== undefined &&
        !scannedLine.inFence &&
        /^\s*- \S/.test(text)
      );
    });
    if (!hasBullet) {
      problems.push({
        rule: "subfeatures-bullets",
        line: subfeatures.line,
        message: 'Section "Sub-features" needs at least one "- " bullet',
      });
    }
  }

  const driving = sections["Driving it with omp-verify"];
  if (driving) {
    interface BulletGroup {
      line: number;
      text: string;
      nested: Array<{ line: number; text: string }>;
    }
    const groups: BulletGroup[] = [];
    for (let index = 0; index < driving.body.length; index += 1) {
      const text = driving.body[index] ?? "";
      const lineNumber = driving.line + 1 + index;
      const scannedLine = scanned[lineNumber - 1];
      if (scannedLine === undefined || scannedLine.inFence) {
        continue;
      }
      if (text.startsWith("- ")) {
        groups.push({ line: lineNumber, text, nested: [] });
      } else if (/^\s+- /.test(text)) {
        groups[groups.length - 1]?.nested.push({ line: lineNumber, text });
      }
    }

    let stepGroups = groups;
    if (groups.length === 0) {
      problems.push({
        rule: "preconditions-first",
        line: driving.line,
        message:
          'The first top-level bullet in "Driving it with omp-verify" must be "- Preconditions:"',
      });
    } else {
      const first = groups[0];
      if (!first) {
        stepGroups = [];
      } else {
        const labelMatch = /^- Preconditions:\s*(.*)$/.exec(first.text);
        if (!labelMatch) {
          problems.push({
            rule: "preconditions-first",
            line: first.line,
            message:
              'The first top-level bullet must be "- Preconditions:" with at least one nested bullet',
          });
        } else {
          stepGroups = groups.slice(1);
          for (const nested of first.nested) {
            const item = nested.text.trim().slice(2).trim();
            if (item.length > 0) {
              preconditions.push(item);
            }
          }
          if (preconditions.length === 0) {
            problems.push({
              rule: "preconditions-first",
              line: first.line,
              message: '"- Preconditions:" needs at least one nested "- " bullet',
            });
          }
        }
      }
    }

    let expectedN = 1;
    for (const group of stepGroups) {
      const labelMatch = /^- Step\s+(\d+):\s*(.*)$/.exec(group.text);
      const action = labelMatch ? (labelMatch[2] ?? "").trim() : "";
      if (!labelMatch || action.length === 0) {
        problems.push({
          rule: "step-label",
          line: group.line,
          message: 'Top-level bullets after preconditions must be "- Step <n>: <action>"',
        });
        continue;
      }
      const declared = Number(labelMatch[1]);
      if (declared !== expectedN) {
        problems.push({
          rule: "step-order",
          line: group.line,
          message: `Expected Step ${expectedN}, found Step ${declared}`,
        });
      }
      expectedN += 1;

      const commandBullets = group.nested
        .map((nested) => ({
          line: nested.line,
          match: /^- Command:\s*(.*)$/.exec(nested.text.trim()),
        }))
        .filter((entry) => entry.match !== null);
      const resultBullets = group.nested
        .map((nested) => ({
          line: nested.line,
          match: /^- Result:\s*(.*)$/.exec(nested.text.trim()),
        }))
        .filter((entry) => entry.match !== null);

      let command = "";
      let argv: string[] = [];
      if (commandBullets.length === 0) {
        problems.push({
          rule: "step-command",
          line: group.line,
          message: `Step ${declared} needs one nested "- Command:" bullet`,
        });
      } else if (commandBullets.length > 1) {
        problems.push({
          rule: "step-command",
          line: commandBullets[1]?.line ?? group.line,
          message: `Step ${declared} has more than one "- Command:" bullet`,
        });
      } else {
        const commandBullet = commandBullets[0];
        const raw = (commandBullet?.match?.[1] ?? "").trim();
        const span = /^`([^`]*)`$/.exec(raw);
        if (!span) {
          problems.push({
            rule: "step-command",
            line: commandBullet?.line ?? group.line,
            message:
              'Command text must be one inline code span starting with "omp-verify "',
          });
        } else {
          command = span[1] ?? "";
          if (!command.startsWith("omp-verify ")) {
            problems.push({
              rule: "step-command",
              line: commandBullet?.line ?? group.line,
              message: `Command must start with "omp-verify ", found "${command}"`,
            });
          } else {
            const split = splitCommandInternal(command);
            if (split.ok) {
              argv = split.argv;
            } else {
              problems.push({
                rule: split.kind === "placeholder" ? "step-placeholder" : "step-command",
                line: commandBullet?.line ?? group.line,
                message: split.message,
              });
            }
          }
        }
      }

      let result = "";
      if (resultBullets.length === 0) {
        problems.push({
          rule: "step-result",
          line: group.line,
          message: `Step ${declared} needs one nested "- Result:" bullet`,
        });
      } else if (resultBullets.length > 1) {
        problems.push({
          rule: "step-result",
          line: resultBullets[1]?.line ?? group.line,
          message: `Step ${declared} has more than one "- Result:" bullet`,
        });
      } else {
        const resultBullet = resultBullets[0];
        result = (resultBullet?.match?.[1] ?? "").trim();
        if (result.length === 0) {
          problems.push({
            rule: "step-result",
            line: resultBullet?.line ?? group.line,
            message: `Step ${declared} needs non-empty text after "- Result:"`,
          });
        }
      }

      steps.push({
        n: declared,
        action,
        command,
        argv,
        result,
        line: group.line,
      });
    }

    if (steps.length === 0) {
      problems.push({
        rule: "steps-missing",
        line: driving.line,
        message: 'Section "Driving it with omp-verify" needs at least one Step',
      });
    }
  }

  problems.sort((a, b) => a.line - b.line);
  return {
    file,
    id,
    title,
    summary,
    sections,
    preconditions,
    steps,
    problems,
  };
}

export function checkFeatureMap(files: MapFiles): MapCheck {
  const sorted = [...files.features].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  );
  const featureFiles = new Set(sorted.map((feature) => feature.file));
  const indexProblems: MapProblem[] = [];
  if (sorted.length === 0) {
    indexProblems.push({
      rule: "map-empty",
      line: 1,
      message: "Feature map has no feature files (*.md besides README.md)",
    });
  }

  const indexLines = (files.index ?? "").split(/\r?\n/);
  const seenFeatures = new Set<string>();
  for (const entry of scanLines(indexLines)) {
    if (entry.inFence) {
      continue;
    }
    const linkPattern = /\[([^\]]*)\]\(([^)\s]+)\)/g;
    for (
      let match = linkPattern.exec(entry.text);
      match !== null;
      match = linkPattern.exec(entry.text)
    ) {
      const target = match[2] ?? "";
      if (
        !target.endsWith(".md") ||
        target.includes("/") ||
        target.includes("\\") ||
        target.includes("://")
      ) {
        continue;
      }
      if (target === "README.md") {
        continue;
      }
      if (!featureFiles.has(target)) {
        indexProblems.push({
          rule: "index-dead",
          line: entry.line,
          message: `Index links to missing feature file "${target}"`,
        });
        continue;
      }
      if (seenFeatures.has(target)) {
        indexProblems.push({
          rule: "index-duplicate",
          line: entry.line,
          message: `Index links feature file "${target}" more than once`,
        });
        continue;
      }
      seenFeatures.add(target);
    }
  }
  for (const feature of sorted) {
    if (!seenFeatures.has(feature.file)) {
      indexProblems.push({
        rule: "index-missing",
        line: 1,
        message: `Index does not link feature file "${feature.file}"`,
      });
    }
  }
  indexProblems.sort((a, b) => a.line - b.line);

  const features = sorted.map((feature) => {
    const parsed = parseFeatureFile(feature.file, feature.text);
    return {
      file: feature.file,
      id: parsed.id,
      title: parsed.title,
      ok: parsed.problems.length === 0,
      problems: parsed.problems,
    };
  });

  return {
    index: {
      path: "README.md",
      ok: indexProblems.length === 0,
      problems: indexProblems,
    },
    features,
    ok:
      indexProblems.length === 0 &&
      features.every((feature) => feature.ok),
  };
}
