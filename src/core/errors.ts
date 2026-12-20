export type ErrorCode = "usage" | "precondition" | "check_failed";

export class VerifyError extends Error {
  readonly code: ErrorCode;
  readonly fix: string;

  constructor(code: ErrorCode, message: string, fix: string) {
    super(message);
    this.name = "VerifyError";
    this.code = code;
    this.fix = fix;
  }
}

export function exitCodeFor(code: ErrorCode): 1 | 2 {
  switch (code) {
    case "check_failed":
      return 1;
    case "usage":
    case "precondition":
      return 2;
  }
}
