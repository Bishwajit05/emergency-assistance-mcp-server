// Spec §7.1 error codes.
export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "PARTICIPANT_INACTIVE",
  "FUND_INACTIVE",
  "INSUFFICIENT_FUNDS",
  "INVALID_STATE_TRANSITION",
  "IDEMPOTENCY_CONFLICT",
  "INTERNAL_ERROR",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AppError";
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}
