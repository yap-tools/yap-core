/**
 * The choices `yap init` and `yap create` make for a new instance: database,
 * file storage, port and public URL (and, for create, the first user's name).
 *
 * Each value comes from the first of: its flag, its usual `YAP_*` variable in
 * the environment, a question in the terminal (interactive mode only), its
 * default. Secrets never have a flag, so they stay out of shell history: the
 * Postgres URL (it carries a password) comes from YAP_DATABASE_URL and the S3
 * secret from YAP_S3_SECRET_ACCESS_KEY, or from a hidden question.
 *
 * Without an Asker (no terminal, `--json` or `--yes`) nothing is asked: unset
 * choices take their defaults, and a value Postgres or S3 needs that is
 * missing is a usage error naming its flag or variable.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { usageError } from "../instance/errors.js";
import type { Asker } from "./prompt.js";

type Env = Record<string, string | undefined>;

export const DEFAULT_PORT = 8787;
export const DEFAULT_USER = "admin";

export type DbChoice = { kind: "sqlite" } | { kind: "postgres"; url: string };

export type StorageChoice =
  | { kind: "fs" }
  | {
      kind: "s3";
      bucket: string;
      region: string;
      /** "" for AWS itself. */
      endpoint: string;
      accessKeyId: string;
      secretAccessKey: string;
      pathStyle: boolean;
    };

export interface InstanceChoices {
  db: DbChoice;
  storage: StorageChoice;
  port: number;
  /** Null when it is the localhost default for the port. */
  baseUrl: string | null;
}

/** The parseArgs options for the choices; `yap init` and `yap create` both take them. */
export const CHOICE_OPTIONS = {
  db: { type: "string" },
  storage: { type: "string" },
  "s3-bucket": { type: "string" },
  "s3-region": { type: "string" },
  "s3-endpoint": { type: "string" },
  "s3-access-key-id": { type: "string" },
  "s3-path-style": { type: "boolean" },
  port: { type: "string" },
  "base-url": { type: "string" },
  yes: { type: "boolean" },
} as const;

export interface ChoiceFlags {
  db?: string;
  storage?: string;
  "s3-bucket"?: string;
  "s3-region"?: string;
  "s3-endpoint"?: string;
  "s3-access-key-id"?: string;
  "s3-path-style"?: boolean;
  port?: string;
  "base-url"?: string;
  yes?: boolean;
}

const S3_FLAGS = ["s3-bucket", "s3-region", "s3-endpoint", "s3-access-key-id", "s3-path-style"] as const;

function dbKind(value: string, from: string): DbChoice["kind"] {
  const v = value.toLowerCase();
  if (v === "sqlite") return "sqlite";
  if (v === "postgres" || v === "pg") return "postgres";
  throw usageError(`${from} must be sqlite or postgres, got ${JSON.stringify(value)}`);
}

function storageKind(value: string, from: string): StorageChoice["kind"] {
  const v = value.toLowerCase();
  if (v === "fs" || v === "s3") return v;
  throw usageError(`${from} must be fs or s3, got ${JSON.stringify(value)}`);
}

/** A port as a number, or a message saying what is wrong with it. */
function parsePort(value: string): number | string {
  if (!/^\d+$/.test(value)) return "must be a number";
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : "must be between 1 and 65535";
}

/** A public URL without its trailing slash, or a message saying what is wrong with it. */
function parseBaseUrl(value: string): { url: string } | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be a URL such as https://yap.example.com";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "must start with http:// or https://";
  return { url: value.replace(/\/+$/, "") };
}

export function localhostUrl(port: number): string {
  return `http://localhost:${port}`;
}

function yesNo(value: string): boolean | undefined {
  const v = value.toLowerCase();
  if (["y", "yes", "true"].includes(v)) return true;
  if (["n", "no", "false"].includes(v)) return false;
  return undefined;
}

/**
 * Resolves every choice. With an Asker, asks for each one no flag or variable
 * gave, re-asking on an answer it cannot use; without one, takes defaults and
 * throws a usage error when Postgres or S3 lacks a value it needs. `user` is
 * asked about only when given (create): pass the `--user` flag's value.
 */
export async function chooseInstance(
  flags: ChoiceFlags,
  env: Env,
  asker: Asker | null,
  user?: { flag: string | undefined },
): Promise<{ choices: InstanceChoices; user?: string }> {
  // An empty variable is unset, as the server reads it (`YAP_PORT=` in an env file, say).
  env = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  // Flags are checked before anything is asked, so a typo never costs a round of questions.
  if (flags.db !== undefined) dbKind(flags.db, "--db");
  if (flags.storage !== undefined) storageKind(flags.storage, "--storage");
  if (flags.port !== undefined && typeof parsePort(flags.port) === "string") {
    throw usageError(`--port ${parsePort(flags.port) as string}`);
  }
  if (flags["base-url"] !== undefined) {
    const parsed = parseBaseUrl(flags["base-url"]);
    if (typeof parsed === "string") throw usageError(`--base-url ${parsed}`);
  }
  const s3Flag = S3_FLAGS.find((f) => flags[f] !== undefined);
  if (s3Flag && flags.storage !== undefined && storageKind(flags.storage, "--storage") !== "s3") {
    throw usageError(`--${s3Flag} goes with --storage s3`);
  }

  const missing: string[] = [];

  /** A value that must not be empty: asked until given, or recorded as missing. */
  const required = async (given: string | undefined, question: string, name: string, hidden = false) => {
    if (given) return given;
    if (!asker) {
      missing.push(name);
      return "";
    }
    for (;;) {
      const answer = await asker.ask(question, { hidden });
      if (!answer) {
        asker.say("  This one is needed.");
        continue;
      }
      try {
        envValue(answer);
        return answer;
      } catch (err) {
        asker.say(`  ${(err as Error).message}`);
      }
    }
  };

  const pick = async <K extends string>(
    given: K | undefined,
    question: string,
    parse: (answer: string) => K,
    fallback: K,
  ): Promise<K> => {
    if (given !== undefined) return given;
    if (!asker) return fallback;
    for (;;) {
      // Only a bad answer is asked again; the input ending propagates.
      const answer = await asker.ask(question, { default: fallback });
      try {
        return parse(answer);
      } catch (err) {
        asker.say(`  ${(err as Error).message}`);
      }
    }
  };

  // Database.
  const dbGiven =
    flags.db !== undefined ? dbKind(flags.db, "--db") : env.YAP_DB ? dbKind(env.YAP_DB, "YAP_DB") : undefined;
  const dbChosen = await pick(dbGiven, "Database: sqlite or postgres", (a) => dbKind(a, "answer"), "sqlite");
  let db: DbChoice = { kind: "sqlite" };
  if (dbChosen === "postgres") {
    const url = await required(
      env.YAP_DATABASE_URL,
      "Postgres connection URL (postgres://user:password@host:5432/db, hidden)",
      "YAP_DATABASE_URL (the Postgres connection URL; never a flag)",
      true,
    );
    db = { kind: "postgres", url };
  }

  // File storage.
  const storageGiven =
    flags.storage !== undefined
      ? storageKind(flags.storage, "--storage")
      : s3Flag
        ? "s3"
        : env.YAP_BLOB
          ? storageKind(env.YAP_BLOB, "YAP_BLOB")
          : undefined;
  const storageChosen = await pick(
    storageGiven,
    "Files: fs (on this disk) or s3 (S3, R2, MinIO…)",
    (a) => storageKind(a, "answer"),
    "fs",
  );
  let storage: StorageChoice = { kind: "fs" };
  if (storageChosen === "s3") {
    const bucket = await required(flags["s3-bucket"] ?? env.YAP_S3_BUCKET, "S3 bucket", "--s3-bucket (or YAP_S3_BUCKET)");
    const region = await pick(flags["s3-region"] ?? env.YAP_S3_REGION, "S3 region", (a) => a, "auto");
    const endpointGiven = flags["s3-endpoint"] ?? env.YAP_S3_ENDPOINT;
    const endpointProblem = (value: string) =>
      value && typeof parseBaseUrl(value) === "string" ? `the S3 endpoint ${parseBaseUrl(value) as string}` : "";
    if (endpointGiven !== undefined && endpointProblem(endpointGiven)) {
      throw usageError(`${flags["s3-endpoint"] !== undefined ? "--s3-endpoint" : "YAP_S3_ENDPOINT"}: ${endpointProblem(endpointGiven)}`);
    }
    const endpoint = await pick(
      endpointGiven,
      "S3 endpoint (blank for AWS; e.g. https://<account>.r2.cloudflarestorage.com)",
      (a) => {
        if (endpointProblem(a)) throw new Error(endpointProblem(a));
        return a;
      },
      "",
    );
    const accessKeyId = await required(
      flags["s3-access-key-id"] ?? env.YAP_S3_ACCESS_KEY_ID,
      "S3 access key id",
      "--s3-access-key-id (or YAP_S3_ACCESS_KEY_ID)",
    );
    const secretAccessKey = await required(
      env.YAP_S3_SECRET_ACCESS_KEY,
      "S3 secret access key (hidden)",
      "YAP_S3_SECRET_ACCESS_KEY (the S3 secret; never a flag)",
      true,
    );
    const pathStyleGiven = flags["s3-path-style"] ?? (env.YAP_S3_FORCE_PATH_STYLE ? env.YAP_S3_FORCE_PATH_STYLE === "true" : undefined);
    const pathStyle =
      (await pick(
        pathStyleGiven === undefined ? undefined : pathStyleGiven ? "yes" : "no",
        "Path-style addressing (MinIO usually needs it)? yes or no",
        (a) => {
          const v = yesNo(a);
          if (v === undefined) throw new Error("answer yes or no");
          return v ? "yes" : "no";
        },
        "no",
      )) === "yes";
    storage = { kind: "s3", bucket, region, endpoint, accessKeyId, secretAccessKey, pathStyle };
  }

  if (missing.length > 0) {
    const what = [db.kind === "postgres" ? "Postgres" : "", storage.kind === "s3" ? "S3" : ""].filter(Boolean).join(" and ");
    throw usageError(`${what} needs ${missing.join(", ")} — nothing was written`);
  }

  // Port and public URL.
  const portGiven = flags.port ?? env.YAP_PORT;
  if (portGiven !== undefined && flags.port === undefined && typeof parsePort(portGiven) === "string") {
    throw usageError(`YAP_PORT ${parsePort(portGiven) as string}`);
  }
  const portText = await pick(
    portGiven,
    "Port",
    (a) => {
      const p = parsePort(a);
      if (typeof p === "string") throw new Error(`the port ${p}`);
      return a;
    },
    String(DEFAULT_PORT),
  );
  const port = Number(portText);

  const baseGiven = flags["base-url"] ?? env.YAP_BASE_URL;
  if (baseGiven !== undefined && flags["base-url"] === undefined && typeof parseBaseUrl(baseGiven) === "string") {
    throw usageError(`YAP_BASE_URL ${parseBaseUrl(baseGiven) as string}`);
  }
  const baseText = await pick(
    baseGiven,
    "Public URL (where people and apps reach this instance)",
    (a) => {
      const u = parseBaseUrl(a);
      if (typeof u === "string") throw new Error(`the public URL ${u}`);
      return a;
    },
    localhostUrl(port),
  );
  const base = (parseBaseUrl(baseText) as { url: string }).url;
  const choices: InstanceChoices = { db, storage, port, baseUrl: base === localhostUrl(port) ? null : base };
  // Every value given by flag or variable must fit in the .env, before anything is confirmed.
  for (const value of [
    db.kind === "postgres" ? db.url : "",
    ...(storage.kind === "s3" ? [storage.bucket, storage.region, storage.endpoint, storage.accessKeyId, storage.secretAccessKey] : []),
    base,
  ]) envValue(value);

  if (!user) return { choices };
  const name = await pick(user.flag, "First user's name", (a) => a, DEFAULT_USER);
  return { choices, user: name };
}

/** Query parameters that carry a Postgres password (libpq and pg-connection-string read both). */
const PASSWORD_PARAMS = ["password", "passwd"];

/** `scheme://user:` ... `@`, up to the last `@`: a password is whatever sits between, encoded or not. */
const USERINFO_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/[^:/?#@]*:)(.*)@/is;
const QUERY_PASSWORD = new RegExp(`([?&](?:${PASSWORD_PARAMS.join("|")})=)([^&#]*)`, "gi");

/**
 * Every password in a Postgres URL, read from the text rather than a URL
 * parser: an unencoded `/` or `?` in a password makes a parser see a host
 * and path instead, and miss it.
 */
export function databaseUrlPasswords(url: string): string[] {
  const found = [url.match(USERINFO_PASSWORD)?.[2] ?? "", ...[...url.matchAll(QUERY_PASSWORD)].map((m) => m[2] ?? "")];
  return found.filter(Boolean);
}

/** A Postgres URL with every password in it masked, for showing back. */
export function maskDatabaseUrl(url: string): string {
  return url.replace(USERINFO_PASSWORD, "$1****@").replace(QUERY_PASSWORD, "$1****");
}

/**
 * One `.env` value. Bare when it is plainly safe; otherwise quoted, so a
 * password holding `#`, spaces or quotes reads back exactly (Node's env
 * parser treats an unquoted `#` as a comment and strips surrounding quotes).
 * Single and backtick quotes are literal there; double quotes expand `\n`.
 */
export function envValue(value: string): string {
  if (/[\r\n]/.test(value)) throw usageError("a value for the .env cannot span lines");
  if (/^[\w./:@%+=,~-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  // Double quotes expand \n, so only for a value without backslashes.
  if (!value.includes('"') && !value.includes("\\")) return `"${value}"`;
  throw usageError("a value for the .env cannot hold ', ` and \" (or a backslash) all at once");
}

/** What will be written, secrets masked: the lines shown before `Write this?`. */
export function summarize(choices: InstanceChoices, user?: string): string[] {
  const { db, storage } = choices;
  const s3 =
    storage.kind === "s3"
      ? `s3: bucket ${storage.bucket}, region ${storage.region}, ` +
        `${storage.endpoint ? `endpoint ${storage.endpoint}` : "AWS"}, path-style ${storage.pathStyle ? "yes" : "no"}, ` +
        `access key id ${storage.accessKeyId}, secret ****`
      : "";
  return [
    `  Database    ${db.kind === "postgres" ? `postgres: ${maskDatabaseUrl(db.url)}` : "sqlite: ./data/yap.db"}`,
    `  Files       ${storage.kind === "s3" ? s3 : "fs: ./data/blobs"}`,
    `  Port        ${choices.port}`,
    `  Public URL  ${choices.baseUrl ?? localhostUrl(choices.port)}`,
    ...(user !== undefined ? [`  First user  ${user}`] : []),
  ];
}
