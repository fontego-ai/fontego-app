import type { ErrorBody } from "@workspaces/core";

/** An error that becomes a JSON response. Messages say what to do, not just what failed. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }

  body(): ErrorBody {
    const error: ErrorBody["error"] = { code: this.code, message: this.message };
    if (this.hint) error.hint = this.hint;
    if (this.details !== undefined) error.details = this.details;
    return { error };
  }
}

export const badRequest = (code: string, message: string, hint?: string, details?: unknown) =>
  new ApiError(400, code, message, hint, details);
export const notFound = (message: string, hint?: string) => new ApiError(404, "not_found", message, hint);
export const forbidden = (message: string, hint?: string) => new ApiError(403, "forbidden", message, hint);
