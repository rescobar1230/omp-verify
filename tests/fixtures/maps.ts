import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MapRule } from "../../src/core/feature-map.ts";

export const VALID_README = `# Features

- [Greeting CLI](greeting-cli.md)
- [Farewell CLI](farewell-cli.md)
`;

export const VALID_GREETING_CLI = `# Greeting CLI

Prints a greeting for a user name.

## Sub-features

- greet a user

## How to get to it (user POV)

Run the greeting command from the repo root.

## Driving it with omp-verify

- Preconditions:
  - A scratch directory is available
- Step 1: Create a scratch run
  - Command: \`omp-verify cli run -- <repo>/bin/greet.js ada\`
  - Result: Prints Hello, ada.
- Step 2: Read the evidence
  - Command: \`omp-verify evidence --run <run-id>\`
  - Result: Shows passed true.

## Gotchas

- None.
`;

export const VALID_FAREWELL_CLI = `# Farewell CLI

Prints a farewell for a user name.

## Sub-features

- say goodbye

## How to get to it (user POV)

Run the farewell command from the repo root.

## Driving it with omp-verify

- Preconditions:
  - A scratch directory is available
- Step 1: Create a scratch run
  - Command: \`omp-verify cli run -- <repo>/bin/bye.js ada\`
  - Result: Prints Bye, ada.
- Step 2: Read the evidence
  - Command: \`omp-verify evidence --run <run-id>\`
  - Result: Shows passed true.

## Gotchas

- None.
`;

export const VALID_MAP: Record<string, string> = {
  "README.md": VALID_README,
  "greeting-cli.md": VALID_GREETING_CLI,
  "farewell-cli.md": VALID_FAREWELL_CLI,
};

export const INVALID_MAPS: Record<MapRule, Record<string, string>> = {
  "map-empty": {
    "README.md": "# Features\n",
  },
  "index-missing": {
    "README.md": "# Features\n\n- [Greeting CLI](greeting-cli.md)\n",
    "greeting-cli.md": VALID_GREETING_CLI,
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "index-dead": {
    "README.md": `${VALID_README}- [Gone](gone.md)\n`,
    "greeting-cli.md": VALID_GREETING_CLI,
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "index-duplicate": {
    "README.md": `# Features\n\n- [Greeting CLI](greeting-cli.md)\n- [Again](greeting-cli.md)\n- [Farewell CLI](farewell-cli.md)\n`,
    "greeting-cli.md": VALID_GREETING_CLI,
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "file-name": {
    "README.md": "# Features\n\n- [Bad](Bad_Name.md)\n",
    "Bad_Name.md": VALID_GREETING_CLI,
  },
  "h1-missing": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace("# Greeting CLI", "Greeting CLI"),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "summary-missing": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "Prints a greeting for a user name.\n\n",
      "",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "h2-sections": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "\n## Gotchas\n\n- None.\n",
      "\n",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "section-empty": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "## Gotchas\n\n- None.\n",
      "## Gotchas\n\n\n",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "subfeatures-bullets": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "- greet a user",
      "* greet a user",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "preconditions-first": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "- Preconditions:\n  - A scratch directory is available\n",
      "",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "steps-missing": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "- Step 1: Create a scratch run\n  - Command: `omp-verify cli run -- <repo>/bin/greet.js ada`\n  - Result: Prints Hello, ada.\n- Step 2: Read the evidence\n  - Command: `omp-verify evidence --run <run-id>`\n  - Result: Shows passed true.\n",
      "",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "step-label": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "Step 2: Read the evidence",
      "Read the evidence",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "step-order": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "Step 2: Read the evidence",
      "Step 3: Read the evidence",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "step-command": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "  - Command: `omp-verify evidence --run <run-id>`\n",
      "",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "step-placeholder": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "`omp-verify evidence --run <run-id>`",
      "`omp-verify evidence --run <other>`",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
  "step-result": {
    "README.md": VALID_README,
    "greeting-cli.md": VALID_GREETING_CLI.replace(
      "  - Result: Shows passed true.",
      "  - Result:",
    ),
    "farewell-cli.md": VALID_FAREWELL_CLI,
  },
};

export function writeMap(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [relative, text] of Object.entries(files)) {
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
