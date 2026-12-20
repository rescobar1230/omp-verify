import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

export function writeMap(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [relative, text] of Object.entries(files)) {
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
