/**
 * The commands that talk to the running instance: `yap user create`, `yap
 * users`, and `yap api` (the sysadmin lane's raw passthrough). Each is plain
 * HTTP against the instance with the sysadmin key from .env. The sysadmin key
 * provisions users and manages their keys; content routes refuse it, so
 * people work with their content over MCP (/mcp) and REST (/v1) with their
 * own access key.
 */
import { parseArgs } from "node:util";

import { CliError } from "../instance/errors.js";
import { apiRequest, requireOk } from "./client.js";
import { table } from "./table.js";
import type { Target } from "./target.js";

async function call(target: Target, method: string, path: string, body?: unknown): Promise<unknown> {
  return requireOk(await apiRequest(target.baseUrl, method, path, target.sysKey(), body));
}

/** List bodies are `{ data: [...] }`; tolerate a bare array for safety. */
function rows(body: unknown): Array<Record<string, unknown>> {
  const data = (body as { data?: unknown })?.data ?? body;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
}

function printJson(body: unknown): void {
  console.log(JSON.stringify(body, null, 2));
}

interface CreateUserResponse {
  user: { id: string; name: string };
  personalSpaceId: string;
  /** Absent where no key may be made: key login is off for the instance. */
  initialKey?: { key: string };
}

/** `--save` once kept the key as the CLI's own credential; the CLI holds no user key now. */
export const SAVE_REMOVED =
  "--save was removed: the CLI no longer acts as a user. Give the printed key to the person's MCP or REST client.";

export async function cmdUserCreate(target: Target, argv: string[]): Promise<void> {
  // Checked before parsing, so a script still passing --save creates no user.
  if (argv.some((a) => a === "--save" || a.startsWith("--save="))) throw new CliError(SAVE_REMOVED);
  const { values, positionals } = parseArgs({
    args: argv,
    options: { email: { type: "string" } },
    allowPositionals: true,
  });
  const name = positionals[0];
  if (!name) throw new CliError("usage: yap user create <name> [--email <address>]");

  // --email invites: the first provider login with that address (verified, or trusted for the provider) claims the account.
  const request = values.email === undefined ? { name } : { name, email: values.email };
  const body = (await call(target, "POST", "/v1/users", request)) as CreateUserResponse;
  console.log(`created user ${body.user.name} (${body.user.id}), personal space ${body.personalSpaceId}`);
  if (!body.initialKey) {
    console.log("No access key: this instance accepts only provider login. The user logs in through a login provider.");
    return;
  }
  console.log("");
  console.log("Access key (shown once; give it to the person's MCP or REST client):");
  console.log(`  ${body.initialKey.key}`);
  console.log("");
  console.log("Connect with it:");
  console.log(`  MCP  ${target.baseUrl}/mcp  (Authorization: Bearer <key>)`);
  console.log(`  REST ${target.baseUrl}/v1`);
}

export async function cmdApi(target: Target, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { sysadmin: { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.sysadmin) {
    console.error("yap: --sysadmin is no longer needed: yap api always sends the sysadmin key (ignored, removed at 1.0)");
  }
  const [method, path, rawBody] = positionals;
  if (!method || !path || !path.startsWith("/")) {
    throw new CliError("usage: yap api <METHOD> </path> [json-body|-]");
  }
  let body: unknown;
  if (rawBody !== undefined) {
    const text = rawBody === "-" ? await readStdin() : rawBody;
    try {
      body = JSON.parse(text);
    } catch {
      throw new CliError("body must be valid JSON (or `-` to read JSON from stdin)");
    }
  }
  // The server's answer is printed as is, a refusal included: content routes
  // refuse the sysadmin key with their own 401.
  const res = await apiRequest(target.baseUrl, method.toUpperCase(), path, target.sysKey(), body);
  if (typeof res.body === "string") console.log(res.body);
  else printJson(res.body);
  if (res.status >= 400) process.exit(1);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** `yap users list|delete`: fixed mappings onto `/v1/users`. */
export async function cmdUsers(target: Target, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { json: { type: "boolean" } },
    allowPositionals: true,
  });
  const [sub = "list", id] = positionals;
  switch (sub) {
    case "list": {
      const body = await call(target, "GET", "/v1/users");
      if (values.json) printJson(body);
      else console.log(table(rows(body), ["id", "name", "createdAt"]));
      return;
    }
    case "delete":
      if (!id) throw new CliError("missing user id");
      await call(target, "DELETE", `/v1/users/${id}`);
      console.log("deleted");
      return;
    default:
      throw new CliError(`unknown command: yap users ${sub} (see \`yap help\`)`);
  }
}
