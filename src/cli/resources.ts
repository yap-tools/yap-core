/**
 * The commands that talk to the running instance: `yap users` (and `yap api`,
 * the sysadmin lane's raw passthrough). Each is plain HTTP against the
 * instance with the sysadmin key from .env. Every `yap users` command is one
 * `/v1/users*` route. The sysadmin key provisions users and manages their
 * keys and connected apps; content routes refuse it, so people work with
 * their content over MCP (/mcp) and REST (/v1) with their own access key.
 *
 * Under `--json` each prints the API's response body as returned (a list
 * gathered across pages as `{data, nextCursor: null}`; an empty body as
 * `null`), and a refusal from the API is an `api` error (see output.ts).
 */
import { parseArgs, type ParseArgsConfig } from "node:util";

import { CliError, usageError } from "../instance/errors.js";
import { apiError, apiRequest, requireOk, type ApiResult } from "./client.js";
import { emit, jsonMode, print } from "./output.js";
import { display, printable, table } from "./table.js";
import type { Target } from "./target.js";

function request(target: Target, method: string, path: string, body?: unknown): Promise<ApiResult> {
  return apiRequest(target.baseUrl, method, path, target.sysKey(), body);
}

async function call(target: Target, method: string, path: string, body?: unknown): Promise<unknown> {
  return requireOk(await request(target, method, path, body));
}

type Row = Record<string, unknown>;

/** List bodies are `{ data: [...] }`; tolerate a bare array for safety. */
function rows(body: unknown): Row[] {
  const data = (body as { data?: unknown })?.data ?? body;
  return Array.isArray(data) ? (data as Row[]) : [];
}

function printJson(body: unknown): void {
  console.log(JSON.stringify(body, null, 2));
}

/** A body for `--json`: what the API returned, with an empty one (a 204) as null. */
function asDocument(body: unknown): unknown {
  return body === "" ? null : body;
}

/** `--save` once kept the key as the CLI's own credential; the CLI holds no user key now. */
export const SAVE_REMOVED =
  "--save was removed: the CLI no longer acts as a user. Give the printed key to the person's MCP or REST client.";

/** Checked before anything else, so a script still passing --save creates no user. */
export function refuseSave(argv: string[]): void {
  if (argv.some((a) => a === "--save" || a.startsWith("--save="))) throw usageError(SAVE_REMOVED);
}

interface Subcommand {
  /** What follows `yap` on the command line; the command table prints it. */
  form: string;
  note: string;
  run(target: Target, argv: string[], form: string): Promise<void>;
}

/**
 * One subcommand's arguments: exactly `count` positionals, each non-empty, and
 * only the flags it names. Anything else is a usage error, before any request.
 */
function parse<const O extends NonNullable<ParseArgsConfig["options"]>>(
  argv: string[],
  form: string,
  count: number,
  options: O,
) {
  const parsed = parseArgs({ args: argv, options, allowPositionals: true });
  const positionals = parsed.positionals as string[];
  if (positionals.length !== count || positionals.includes("")) throw usageError(`usage: yap ${form}`);
  return { values: parsed.values, positionals };
}

/**
 * `/v1/users/…` with each part kept inside its own segment. "." and ".." would
 * be resolved away from the path and reach another route, so they are no id.
 */
function userPath(...parts: string[]): string {
  const segments = parts.map((part) => {
    if (part === "." || part === "..") throw usageError(`not an id: ${JSON.stringify(part)}`);
    return encodeURIComponent(part);
  });
  return ["/v1/users", ...segments].join("/");
}

/**
 * `--deny a,b`; a repeated flag adds to the list, since dropping an earlier one
 * would lift a restriction. An empty value is refused rather than read as
 * "deny nothing".
 */
function capabilityList(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  const names = values.flatMap((value) => value.split(",")).map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) throw usageError("--deny needs at least one capability");
  return names;
}

function printUser(user: Row): void {
  if (jsonMode()) return;
  const width = Math.max(...Object.keys(user).map((field) => field.length));
  for (const [field, value] of Object.entries(user)) {
    const text = Array.isArray(value) ? printable(value.join(",") || "(none)") : display(value);
    console.log(`${field.padEnd(width)}  ${text}`);
  }
}

/** A new key, the one time it is readable, and where to use it. */
function printKey(target: Target, key: string): void {
  print("");
  print("Access key (shown once; give it to the person's MCP or REST client):");
  print(`  ${key}`);
  print("");
  print("Connect with it:");
  print(`  MCP  ${target.baseUrl}/mcp  (Authorization: Bearer <key>)`);
  print(`  REST ${target.baseUrl}/v1`);
}

export interface CreateUserResponse {
  user: { id: string; name: string };
  personalSpaceId: string;
  /** Absent where no key may be made: key login is off for the instance or the user. */
  initialKey?: { key: string };
}

const CREATE_FORM =
  "users create <name> [--email <a>] [--external-id <x>] [--provider-login-only] [--deny <cap,cap>]";

export interface CreatedUser {
  status: number;
  body: CreateUserResponse;
  providerLoginOnly: boolean;
}

/** `yap users create`: prints the outcome, or under --json the API's body as is (the key included). */
export async function cmdUserCreate(target: Target, argv: string[]): Promise<void> {
  const created = await createUser(target, argv);
  printCreatedUser(target, created);
  emit(created.body);
}

/** Creates the user; `yap create` runs it too, for an instance's first user. */
export async function createUser(target: Target, argv: string[]): Promise<CreatedUser> {
  refuseSave(argv);
  const { values, positionals } = parse(argv, CREATE_FORM, 1, {
    email: { type: "string" },
    "external-id": { type: "string" },
    "provider-login-only": { type: "boolean" },
    deny: { type: "string", multiple: true },
  });
  const providerLoginOnly = values["provider-login-only"];
  // Flags left out stay undefined, so JSON.stringify leaves them out of the body.
  const res = await request(target, "POST", "/v1/users", {
    name: positionals[0],
    email: values.email,
    externalId: values["external-id"],
    providerLoginOnly,
    deniedCapabilities: capabilityList(values.deny),
  });
  const body = requireOk(res) as CreateUserResponse;
  return { status: res.status, body, providerLoginOnly: providerLoginOnly === true };
}

/** What `users create` prints for a person: the user, then their key and where to use it. */
export function printCreatedUser(target: Target, { status, body, providerLoginOnly }: CreatedUser): void {
  // 200 without a key: the externalId already named a user.
  if (status === 200 && !body.initialKey) {
    print(
      `a user with that external id already exists: ${printable(body.user.name)} (${body.user.id}). ` +
        "Nothing was created and no key was issued.",
    );
    return;
  }
  print(`created user ${printable(body.user.name)} (${body.user.id}), personal space ${body.personalSpaceId}`);
  if (body.initialKey) return printKey(target, body.initialKey.key);
  print(
    providerLoginOnly
      ? "No access key: this user is provider-login-only and logs in through a login provider."
      : "No access key: this instance accepts only provider login. The user logs in through a login provider.",
  );
}

async function listUsers(target: Target, argv: string[], form: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "external-id": { type: "string" } },
    allowPositionals: true,
  });
  // `list` is still here when flags precede it, and absent when it was left out.
  if (positionals.length > 1 || (positionals[0] ?? "list") !== "list") throw usageError(`usage: yap ${form}`);
  const query = new URLSearchParams();
  if (values["external-id"] !== undefined) query.set("externalId", values["external-id"]);
  const users: Row[] = [];
  let cursor: string | null | undefined;
  do {
    if (cursor) query.set("cursor", cursor);
    const search = query.toString();
    const page = await call(target, "GET", search ? `/v1/users?${search}` : "/v1/users");
    users.push(...rows(page));
    cursor = (page as { nextCursor?: string | null }).nextCursor;
  } while (cursor);
  print(table(users, ["id", "name", "email", "providerLoginOnly", "createdAt"]));
  emit({ data: users, nextCursor: null });
}

async function showUser(target: Target, argv: string[], form: string): Promise<void> {
  const [id] = parse(argv, form, 1, {}).positionals;
  const user = await call(target, "GET", userPath(id!));
  printUser(user as Row);
  emit(user);
}

async function updateUser(target: Target, argv: string[], form: string): Promise<void> {
  const { values, positionals } = parse(argv, form, 1, {
    email: { type: "string" },
    "clear-email": { type: "boolean" },
    deny: { type: "string", multiple: true },
    "clear-deny": { type: "boolean" },
    "provider-login-only": { type: "string" },
  });
  if (values.email !== undefined && values["clear-email"]) {
    throw usageError("give --email or --clear-email, not both");
  }
  if (values.deny !== undefined && values["clear-deny"]) {
    throw usageError("give --deny or --clear-deny, not both");
  }
  const flag = values["provider-login-only"];
  if (flag !== undefined && flag !== "true" && flag !== "false") {
    throw usageError("--provider-login-only takes true or false");
  }
  const patch = {
    email: values["clear-email"] ? null : values.email,
    deniedCapabilities: values["clear-deny"] ? [] : capabilityList(values.deny),
    providerLoginOnly: flag === undefined ? undefined : flag === "true",
  };
  if (Object.values(patch).every((value) => value === undefined)) throw usageError(`usage: yap ${form}`);
  const user = await call(target, "PATCH", userPath(positionals[0]!), patch);
  printUser(user as Row);
  if (patch.providerLoginOnly) {
    print("their keys are refused from now on, and connections made with a key were revoked.");
  }
  emit(user);
}

async function deleteUser(target: Target, argv: string[], form: string): Promise<void> {
  const { values, positionals } = parse(argv, form, 1, { yes: { type: "boolean" } });
  const [id] = positionals;
  const path = userPath(id!);
  // No prompt: the same command works for a person, an agent and a script.
  if (!values.yes) {
    throw usageError(`this deletes user ${id}, their personal space and everything in it. Run again with --yes.`);
  }
  const body = await call(target, "DELETE", path);
  print("deleted");
  emit(asDocument(body));
}

async function listKeys(target: Target, argv: string[], form: string): Promise<void> {
  const [id] = parse(argv, form, 1, {}).positionals;
  const body = await call(target, "GET", userPath(id!, "keys"));
  print(table(rows(body), ["id", "name", "issuer", "scope.role", "createdAt"]));
  emit(body);
}

async function issueKey(target: Target, argv: string[], form: string): Promise<void> {
  const { values, positionals } = parse(argv, form, 2, { role: { type: "string" } });
  const [id, name] = positionals;
  // The API owns the role names and words the refusal of an unknown one.
  const scope = values.role === undefined ? undefined : { role: values.role };
  const key = (await call(target, "POST", userPath(id!, "keys"), { name, scope })) as {
    id: string;
    name: string;
    key: string;
  };
  print(`issued key ${printable(key.name)} (${key.id}) for user ${id}`);
  printKey(target, key.key);
  emit(key);
}

async function revokeKey(target: Target, argv: string[], form: string): Promise<void> {
  const [id, keyId] = parse(argv, form, 2, {}).positionals;
  const body = await call(target, "DELETE", userPath(id!, "keys", keyId!));
  print("revoked");
  emit(asDocument(body));
}

async function listConnections(target: Target, argv: string[], form: string): Promise<void> {
  const [id] = parse(argv, form, 1, {}).positionals;
  const body = await call(target, "GET", userPath(id!, "oauth-grants"));
  print(table(rows(body), ["id", "client.name", "scope", "createdAt", "lastUsedAt"]));
  emit(body);
}

async function revokeConnection(target: Target, argv: string[], form: string): Promise<void> {
  const [id, grantId] = parse(argv, form, 2, {}).positionals;
  const body = await call(target, "DELETE", userPath(id!, "oauth-grants", grantId!));
  print("revoked");
  emit(asDocument(body));
}

/** `yap users …`, keyed by the words after `users`, in the order help lists them. */
export const USERS_COMMANDS: Record<string, Subcommand> = {
  list: {
    form: "users list [--external-id <x>]",
    note: "Every user, or the one with that external id",
    run: listUsers,
  },
  show: { form: "users show <id>", note: "One user's fields", run: showUser },
  create: {
    form: CREATE_FORM,
    note:
      "Create a user; prints their access key once and the MCP and REST addresses to connect with. " +
      "Nothing is saved",
    run: cmdUserCreate,
  },
  update: {
    form:
      "users update <id> [--email <a> | --clear-email] [--deny <cap,cap> | --clear-deny] " +
      "[--provider-login-only <true|false>]",
    note: "Change a user; --deny replaces the whole list of denied account capabilities",
    run: updateUser,
  },
  delete: {
    form: "users delete <id> --yes",
    note: "Delete a user, their personal space and everything in it",
    run: deleteUser,
  },
  "keys list": { form: "users keys list <id>", note: "A user's access keys", run: listKeys },
  "keys issue": {
    form: "users keys issue <id> <name> [--role reader|writer|editor|manager]",
    note: "Issue a key, printed once; --role limits what it can do",
    run: issueKey,
  },
  "keys revoke": { form: "users keys revoke <id> <keyId>", note: "Revoke a user's key", run: revokeKey },
  "connections list": {
    form: "users connections list <id>",
    note: "A user's connected apps",
    run: listConnections,
  },
  "connections revoke": {
    form: "users connections revoke <id> <grantId>",
    note: "Disconnect one of them",
    run: revokeConnection,
  },
};

export async function cmdUsers(target: Target, argv: string[]): Promise<void> {
  // Bare `yap users`, or flags first, is `list`, which then sees all of argv.
  const first = argv[0];
  const implied = first === undefined || first.startsWith("-");
  const words = first === "keys" || first === "connections" ? 2 : 1;
  const name = implied ? "list" : argv.slice(0, words).join(" ");
  if (!Object.hasOwn(USERS_COMMANDS, name)) {
    throw usageError(`unknown command: yap users ${name} (see \`yap help users\`)`);
  }
  const command = USERS_COMMANDS[name]!;
  const rest = implied ? argv : argv.slice(words);
  await command.run(target, rest, command.form);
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
    throw usageError("usage: yap api <METHOD> </path> [json-body|-]");
  }
  let body: unknown;
  if (rawBody !== undefined) {
    const text = rawBody === "-" ? await readStdin() : rawBody;
    try {
      body = JSON.parse(text);
    } catch {
      throw usageError("body must be valid JSON (or `-` to read JSON from stdin)");
    }
  }
  // The server's answer is printed as is, a refusal included: content routes
  // refuse the sysadmin key with their own 401. Under --json a refusal is an
  // `api` error on stderr instead, so stdout only ever holds a success.
  const res = await apiRequest(target.baseUrl, method.toUpperCase(), path, target.sysKey(), body);
  if (jsonMode()) {
    if (res.status >= 400) throw apiError(res);
    emit(asDocument(res.body));
    return;
  }
  if (typeof res.body === "string") console.log(res.body);
  else printJson(res.body);
  if (res.status >= 400) process.exit(1);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
