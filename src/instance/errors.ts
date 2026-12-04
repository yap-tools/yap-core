/**
 * An operator-facing failure: printed as one line by the CLI entry, no stack
 * trace. Lives in the instance layer so every layer that ships with the
 * manager-only CLI (cli/, instance/) and the server-side command
 * implementations (backup/run.ts) raise the same type.
 *
 * `code` is the stable, machine-readable kind of failure that `--json` prints
 * (see cli/output.ts); `usage` also decides the exit code (2, not 1).
 */
export type ErrorCode =
  /** Bad or missing arguments, an unknown command or flag. Exits 2. */
  | "usage"
  /** No instance, no server installed, no such thing to act on. */
  | "not_found"
  /** The instance is not running where the command needs it to be. */
  | "not_running"
  /** The instance did not answer. */
  | "unreachable"
  /** A preflight or an upgrade check refused the target. */
  | "refused"
  /** The instance answered with an error; details carry its status and code. */
  | "api"
  /** Anything else. */
  | "failed";

export class CliError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "failed",
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A usage error: bad or missing arguments. */
export function usageError(message: string): CliError {
  return new CliError(message, "usage");
}
