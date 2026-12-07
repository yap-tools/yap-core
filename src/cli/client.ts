/**
 * The CLI's API client. Commands that act on the running instance go through
 * its HTTP API — never the database or the filesystem — with the sysadmin key
 * from .env, so the CLI has exactly the sysadmin lane's authority, like any
 * other client presenting that key.
 */
import { CliError } from "../instance/errors.js";

export interface ApiResult {
  status: number;
  body: unknown;
}

export async function apiRequest(
  baseUrl: string,
  method: string,
  path: string,
  key: string,
  body?: unknown,
): Promise<ApiResult> {
  let res: Response;
  try {
    res = await fetch(baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new CliError(`could not reach ${baseUrl} — is the instance running? (\`yap start\`)`, "unreachable");
  }
  const text = await res.text();
  let parsed: unknown = text;
  if (res.headers.get("content-type")?.includes("application/json")) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // leave as text
    }
  }
  return { status: res.status, body: parsed };
}

/**
 * The `api` error for a failed answer: the API's own message, and in its
 * details the HTTP status and the API's own error code (null if it gave none).
 */
export function apiError(res: ApiResult): CliError {
  const error = (res.body as { error?: { message?: unknown; code?: unknown } } | undefined)?.error;
  const message = typeof error?.message === "string" ? error.message : `request failed with status ${res.status}`;
  const code = typeof error?.code === "string" ? error.code : null;
  return new CliError(message, "api", { status: res.status, code });
}

/** Unwrap a 2xx body or throw the API's own error message. */
export function requireOk(res: ApiResult): unknown {
  if (res.status >= 200 && res.status < 300) return res.body;
  throw apiError(res);
}
