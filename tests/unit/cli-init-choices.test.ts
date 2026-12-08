/**
 * `yap init` / `yap create` choices: database, file storage, port and public
 * URL, from flags, the environment, questions in a terminal or defaults, and
 * the .env each combination writes. The question flow runs through injected
 * streams, so no terminal is needed; the real entry is run with no terminal
 * to show nothing prompts there.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { parseEnv, promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { chooseInstance, databaseUrlPasswords, envValue, maskDatabaseUrl, summarize, type ChoiceFlags } from "../../src/cli/choices.js";
import { initInstance, overriddenSettings } from "../../src/cli/init.js";
import { Prompter } from "../../src/cli/prompt.js";
import { cmdInit } from "../../src/cli/setup.js";
import { CliError } from "../../src/instance/errors.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-init-choices-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The .env written into dir, parsed the way the server reads it. */
function envOf(dir: string): Record<string, string | undefined> {
  return parseEnv(readFileSync(join(dir, ".env"), "utf8")) as Record<string, string | undefined>;
}

async function usageErrorOf(work: Promise<unknown>): Promise<string> {
  const err = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  expect((err as CliError).code).toBe("usage");
  return (err as CliError).message;
}

const S3_ENV = {
  YAP_S3_SECRET_ACCESS_KEY: "s3-secret",
};

describe("chooseInstance without a terminal", () => {
  it("takes the defaults for everything not given", async () => {
    const { choices } = await chooseInstance({}, {}, null);
    expect(choices).toEqual({ db: { kind: "sqlite" }, storage: { kind: "fs" }, port: 8787, baseUrl: null });
  });

  it("takes Postgres with its URL from the environment, never a flag", async () => {
    const { choices } = await chooseInstance({ db: "postgres" }, { YAP_DATABASE_URL: "postgres://u:p@h/db" }, null);
    expect(choices.db).toEqual({ kind: "postgres", url: "postgres://u:p@h/db" });
  });

  it("is a usage error naming the variable when Postgres has no URL", async () => {
    const message = await usageErrorOf(chooseInstance({ db: "postgres" }, {}, null));
    expect(message).toContain("YAP_DATABASE_URL");
    expect(message).toContain("nothing was written");
  });

  it("takes S3 from flags, the secret from the environment, and fills region and path-style defaults", async () => {
    const flags: ChoiceFlags = { storage: "s3", "s3-bucket": "b", "s3-access-key-id": "AKID" };
    const { choices } = await chooseInstance(flags, S3_ENV, null);
    expect(choices.storage).toEqual({
      kind: "s3",
      bucket: "b",
      region: "auto",
      endpoint: "",
      accessKeyId: "AKID",
      secretAccessKey: "s3-secret",
      pathStyle: false,
    });
  });

  it("names every missing S3 value at once", async () => {
    const message = await usageErrorOf(chooseInstance({ storage: "s3" }, {}, null));
    expect(message).toContain("--s3-bucket (or YAP_S3_BUCKET)");
    expect(message).toContain("--s3-access-key-id (or YAP_S3_ACCESS_KEY_ID)");
    expect(message).toContain("YAP_S3_SECRET_ACCESS_KEY");
  });

  it("lets a flag win over its variable, and reads the usual YAP_* names otherwise", async () => {
    const env = {
      YAP_BLOB: "s3",
      YAP_S3_BUCKET: "from-env",
      YAP_S3_REGION: "eu-west-1",
      YAP_S3_ENDPOINT: "http://localhost:9000",
      YAP_S3_ACCESS_KEY_ID: "env-id",
      YAP_S3_FORCE_PATH_STYLE: "true",
      YAP_PORT: "9000",
      YAP_BASE_URL: "https://yap.example.com/",
      ...S3_ENV,
    };
    const { choices } = await chooseInstance({ "s3-bucket": "from-flag", port: "9100" }, env, null);
    expect(choices.storage).toMatchObject({
      bucket: "from-flag",
      region: "eu-west-1",
      endpoint: "http://localhost:9000",
      accessKeyId: "env-id",
      pathStyle: true,
    });
    expect(choices.port).toBe(9100);
    expect(choices.baseUrl).toBe("https://yap.example.com");
  });

  it("treats an S3 flag as choosing S3, and refuses one next to --storage fs", async () => {
    const { choices } = await chooseInstance({ "s3-bucket": "b", "s3-access-key-id": "k" }, S3_ENV, null);
    expect(choices.storage.kind).toBe("s3");
    expect(await usageErrorOf(chooseInstance({ storage: "fs", "s3-bucket": "b" }, {}, null))).toContain(
      "--s3-bucket goes with --storage s3",
    );
  });

  it("refuses bad flag values before anything else", async () => {
    expect(await usageErrorOf(chooseInstance({ db: "mysql" }, {}, null))).toContain("--db must be sqlite or postgres");
    expect(await usageErrorOf(chooseInstance({ storage: "gcs" }, {}, null))).toContain("--storage must be fs or s3");
    expect(await usageErrorOf(chooseInstance({ port: "http" }, {}, null))).toContain("--port must be a number");
    expect(await usageErrorOf(chooseInstance({ port: "70000" }, {}, null))).toContain("between 1 and 65535");
    expect(await usageErrorOf(chooseInstance({ "base-url": "ftp://x" }, {}, null))).toContain("http:// or https://");
  });

  it("treats an empty variable as unset", async () => {
    const { choices } = await chooseInstance({}, { YAP_PORT: "", YAP_BASE_URL: "", YAP_DB: "" }, null);
    expect(choices).toEqual({ db: { kind: "sqlite" }, storage: { kind: "fs" }, port: 8787, baseUrl: null });
  });

  it("refuses, before anything is written, a given value the .env cannot hold", async () => {
    const message = await usageErrorOf(chooseInstance({ db: "postgres" }, { YAP_DATABASE_URL: "postgres://u:'`\"@h/d" }, null));
    expect(message).toContain("cannot hold");
  });

  it("drops a public URL that is just the localhost default", async () => {
    const { choices } = await chooseInstance({ port: "9001", "base-url": "http://localhost:9001/" }, {}, null);
    expect(choices.baseUrl).toBeNull();
  });
});

describe("the .env each choice writes", () => {
  it("SQLite and files on disk: the paths as before, Postgres and S3 as commented hints", () => {
    const dir = tempDir();
    initInstance(dir);
    const text = readFileSync(join(dir, ".env"), "utf8");
    const env = envOf(dir);
    expect(env.YAP_SQLITE_PATH).toBe("./data/yap.db");
    expect(env.YAP_BLOB_FS_ROOT).toBe("./data/blobs");
    expect(env.YAP_PORT).toBe("8787");
    expect(env.YAP_DB).toBeUndefined();
    expect(env.YAP_BLOB).toBeUndefined();
    expect(env.YAP_BASE_URL).toBeUndefined();
    expect(text).toContain("# YAP_DB=postgres");
    expect(text).toContain("# YAP_BLOB=s3");
    expect(text).toContain("# YAP_S3_BUCKET=");
    expect(text).toContain("# YAP_BASE_URL=http://localhost:8787");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  });

  it("Postgres and S3: those settings instead of the paths, which stay as hints", () => {
    const dir = tempDir();
    initInstance(dir, {
      db: { kind: "postgres", url: "postgres://yap:p#ss w'rd@db:5432/yap" },
      storage: {
        kind: "s3",
        bucket: "files",
        region: "auto",
        endpoint: "https://acct.r2.cloudflarestorage.com",
        accessKeyId: "AKID",
        secretAccessKey: "se/cr+et",
        pathStyle: true,
      },
      port: 9001,
      baseUrl: "https://yap.example.com",
    });
    const text = readFileSync(join(dir, ".env"), "utf8");
    const env = envOf(dir);
    expect(env).toMatchObject({
      YAP_DB: "postgres",
      YAP_DATABASE_URL: "postgres://yap:p#ss w'rd@db:5432/yap",
      YAP_BLOB: "s3",
      YAP_S3_BUCKET: "files",
      YAP_S3_REGION: "auto",
      YAP_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      YAP_S3_ACCESS_KEY_ID: "AKID",
      YAP_S3_SECRET_ACCESS_KEY: "se/cr+et",
      YAP_S3_FORCE_PATH_STYLE: "true",
      YAP_PORT: "9001",
      YAP_BASE_URL: "https://yap.example.com",
    });
    expect(env.YAP_SQLITE_PATH).toBeUndefined();
    expect(env.YAP_BLOB_FS_ROOT).toBeUndefined();
    expect(text).toContain("# YAP_SQLITE_PATH=./data/yap.db");
    expect(text).toContain("# YAP_BLOB_FS_ROOT=./data/blobs");
  });

  it("leaves YAP_S3_ENDPOINT out for AWS itself", () => {
    const dir = tempDir();
    initInstance(dir, {
      storage: { kind: "s3", bucket: "b", region: "us-east-1", endpoint: "", accessKeyId: "k", secretAccessKey: "s", pathStyle: false },
    });
    expect(envOf(dir).YAP_S3_ENDPOINT).toBeUndefined();
    expect(envOf(dir).YAP_S3_FORCE_PATH_STYLE).toBe("false");
  });

  it("quotes values so they read back exactly, and refuses what cannot", () => {
    for (const value of ["plain", "a#b", "with space", "it's", "both'\"", "back\\slash'", "$HOME"]) {
      expect(parseEnv(`X=${envValue(value)}`).X).toBe(value);
    }
    expect(() => envValue("two\nlines")).toThrow(CliError);
    expect(() => envValue("'`\"")).toThrow(CliError);
  });
});

/** A Prompter over streams: answers are written to `input`, everything shown lands in `shown()`. */
function streams(answers: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => (text += chunk.toString()));
  input.write(answers.map((a) => `${a}\n`).join(""));
  return { prompter: new Prompter(input, output, false), shown: () => text, input };
}

describe("the questions in a terminal", () => {
  it("keeps every default on Enter", async () => {
    const { prompter, shown } = streams(["", "", "", ""]);
    const { choices } = await chooseInstance({}, {}, prompter);
    prompter.close();
    expect(choices).toEqual({ db: { kind: "sqlite" }, storage: { kind: "fs" }, port: 8787, baseUrl: null });
    expect(shown()).toContain("Database: sqlite or postgres [sqlite]: ");
    expect(shown()).toContain("Port [8787]: ");
    expect(shown()).toContain("Public URL (where people and apps reach this instance) [http://localhost:8787]: ");
  });

  it("asks only what no flag or variable gave, re-asks a bad answer, and never echoes a secret", async () => {
    const { prompter, shown } = streams([
      "mysql", // re-asked
      "postgres",
      "postgres://yap:db-password@db/yap", // hidden
      "s3",
      "", // bucket is required: re-asked
      "files",
      "", // region: auto
      "not a url", // endpoint: re-asked
      "http://minio:9000",
      "AKID",
      "s3-password", // hidden
      "maybe", // re-asked
      "y",
      "9001",
      "",
    ]);
    const { choices, user } = await chooseInstance({}, {}, prompter, { flag: "ann" });
    prompter.close();
    expect(choices).toEqual({
      db: { kind: "postgres", url: "postgres://yap:db-password@db/yap" },
      storage: {
        kind: "s3",
        bucket: "files",
        region: "auto",
        endpoint: "http://minio:9000",
        accessKeyId: "AKID",
        secretAccessKey: "s3-password",
        pathStyle: true,
      },
      port: 9001,
      baseUrl: null,
    });
    expect(user).toBe("ann");
    expect(shown()).toContain("answer must be sqlite or postgres");
    expect(shown()).toContain("This one is needed.");
    expect(shown()).toContain("answer yes or no");
    expect(shown()).toContain("[http://localhost:9001]");
    expect(shown()).not.toContain("First user");
    expect(shown()).not.toContain("db-password");
    expect(shown()).not.toContain("s3-password");
  });

  it("asks a secret again when the .env could not hold it", async () => {
    const { prompter, shown } = streams(["postgres", "postgres://u:'`\"@h/d", "postgres://u:ok@h/d", "", "", ""]);
    const { choices } = await chooseInstance({}, {}, prompter);
    prompter.close();
    expect(choices.db).toEqual({ kind: "postgres", url: "postgres://u:ok@h/d" });
    expect(shown()).toContain("cannot hold");
  });

  it("asks for the first user's name on create, admin by default", async () => {
    const { prompter, shown } = streams(["", "", "", "", ""]);
    const { user } = await chooseInstance({}, {}, prompter, { flag: undefined });
    prompter.close();
    expect(user).toBe("admin");
    expect(shown()).toContain("First user's name [admin]: ");
  });

  it("does not ask for a value the environment gave", async () => {
    const { prompter, shown } = streams(["", ""]);
    const env = { YAP_DB: "postgres", YAP_DATABASE_URL: "postgres://x@y/z", YAP_BLOB: "fs", YAP_PORT: "8800" };
    const { choices } = await chooseInstance({}, env, prompter);
    prompter.close();
    expect(choices.db.kind).toBe("postgres");
    expect(shown()).not.toContain("Database");
    expect(shown()).not.toContain("Postgres connection URL");
    expect(shown()).not.toContain("Port");
  });

  it("stops, writing nothing, when the input ends mid-way", async () => {
    const { prompter, input } = streams([]);
    input.end();
    const err = await chooseInstance({}, {}, prompter).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toContain("nothing was written");
  });

  it("masks secrets in the summary", () => {
    const lines = summarize(
      {
        db: { kind: "postgres", url: "postgres://yap:db-password@db/yap" },
        storage: { kind: "s3", bucket: "b", region: "auto", endpoint: "", accessKeyId: "AKID", secretAccessKey: "s3-password", pathStyle: false },
        port: 8787,
        baseUrl: null,
      },
      "admin",
    ).join("\n");
    expect(lines).toContain("postgres://yap:****@db/yap");
    expect(lines).toContain("access key id AKID, secret ****");
    expect(lines).toContain("First user  admin");
    expect(lines).not.toContain("password");
    expect(maskDatabaseUrl("not a url")).toBe("not a url");
    // Unencoded / in the password: a URL parser would read a host and a path instead.
    expect(maskDatabaseUrl("postgres://yap:5432/abc@db.example.com/yap")).toBe("postgres://yap:****@db.example.com/yap");
    expect(databaseUrlPasswords("postgres://yap:5432/abc@db/yap?passwd=two")).toEqual(["5432/abc", "two"]);
    expect(maskDatabaseUrl("postgres://db/yap?user=alice&password=qs-secret&sslmode=require")).toBe(
      "postgres://db/yap?user=alice&password=****&sslmode=require",
    );
  });
});

describe("the questions in terminal mode (raw input, readline echoing)", () => {
  /** A terminal-mode Prompter; keys are written after each question is shown. */
  function tty() {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new PassThrough();
    let text = "";
    output.on("data", (chunk: Buffer) => (text += chunk.toString()));
    return { prompter: new Prompter(input, output, true), input, shown: () => text };
  }

  it("echoes visible answers, never hidden ones, and keeps no history to bring them back", async () => {
    const { prompter, input, shown } = tty();
    const visible = prompter.ask("Visible");
    input.write("plain\r");
    expect(await visible).toBe("plain");
    const hidden = prompter.ask("Hidden", { hidden: true });
    input.write("top-secret\r");
    expect(await hidden).toBe("top-secret");
    const next = prompter.ask("Next", { default: "d" });
    input.write("\x1b[A\r"); // Up, then Enter
    expect(await next).toBe("d");
    prompter.close();
    expect(shown()).toContain("plain");
    expect(shown()).not.toContain("top-secret");
  });

  it("Ctrl+C ends the questions and drops answers typed ahead", async () => {
    const { prompter, input } = tty();
    const first = prompter.ask("First");
    input.write("a\r\r\r\x03");
    expect(await first).toBe("a");
    await expect(prompter.ask("Second")).rejects.toThrow("nothing was written");
  });
});

describe("yap init through the questions", () => {
  function silenceStdout() {
    vi.spyOn(console, "log").mockImplementation(() => {});
  }

  it("writes nothing when the summary is answered n", async () => {
    silenceStdout();
    const dir = tempDir();
    const { prompter, shown } = streams(["", "", "", "", "", "n"]);
    const err = await cmdInit(dir, ["--no-install"], { asker: prompter }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toContain("nothing was written");
    expect(shown()).toContain("About to write");
    expect(shown()).toContain("Write this? [Y/n]: ");
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(existsSync(join(dir, "data"))).toBe(false);
  });

  it("writes the answers on Enter at the summary", async () => {
    silenceStdout();
    const dir = tempDir();
    const { prompter } = streams(["", "postgres", "postgres://yap:pw@db/yap", "", "9002", "", ""]);
    await cmdInit(dir, ["--no-install"], { asker: prompter });
    expect(envOf(dir)).toMatchObject({ YAP_DB: "postgres", YAP_DATABASE_URL: "postgres://yap:pw@db/yap", YAP_PORT: "9002" });
  });

  it("asks nothing with --yes", async () => {
    silenceStdout();
    const dir = tempDir();
    const { prompter, shown } = streams([]);
    await cmdInit(dir, ["--no-install", "--yes"], { asker: prompter });
    expect(shown()).toBe("");
    expect(envOf(dir).YAP_PORT).toBe("8787");
  });

  it("names the shell variables that will override what was written", () => {
    const dir = tempDir();
    const { envPath } = initInstance(dir, { port: 9001 });
    expect(overriddenSettings(envPath, { YAP_PORT: "9001", YAP_DB: "sqlite", HOME: "/x" })).toEqual([]);
    // Equal once read the way the server reads them, or not read at all by the chosen backends.
    expect(
      overriddenSettings(envPath, {
        YAP_BASE_URL: "http://localhost:9001/",
        YAP_DATABASE_URL: "postgres://unused@h/d",
        YAP_S3_BUCKET: "",
        YAP_PORT: "9001",
      }),
    ).toEqual([]);
    const other = join(dir, "other.env");
    writeFileSync(other, "");
    expect(overriddenSettings(envPath, { YAP_ENV_FILE: other })).toEqual(["YAP_ENV_FILE"]);
    expect(overriddenSettings(envPath, { YAP_DB: "pg", YAP_BLOB: "s3", YAP_PORT: "8787" })).toEqual(
      expect.arrayContaining(["YAP_DB", "YAP_BLOB", "YAP_PORT", "YAP_DATABASE_URL", "YAP_S3_BUCKET"]),
    );
  });

  it("refuses an existing .env before asking anything", async () => {
    silenceStdout();
    const dir = tempDir();
    initInstance(dir);
    const { prompter, shown } = streams([]);
    await expect(cmdInit(dir, ["--no-install"], { asker: prompter })).rejects.toThrow("already exists");
    expect(shown()).toBe("");
  });
});

describe("yap init with no terminal (the real entry)", () => {
  async function yap(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE"))), ...extraEnv };
    try {
      const { stdout, stderr } = await run(TSX, [ENTRY, ...args], { cwd, env: env as NodeJS.ProcessEnv });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("takes the defaults without asking", async () => {
    const dir = tempDir();
    const r = await yap(["init", "--no-install"], dir);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("Database:");
    expect(envOf(dir).YAP_SQLITE_PATH).toBe("./data/yap.db");
  });

  it("takes Postgres and S3 from flags and the environment", async () => {
    const dir = tempDir();
    const r = await yap(
      ["init", "--no-install", "--db", "postgres", "--storage", "s3", "--s3-bucket", "b", "--s3-access-key-id", "k", "--s3-path-style"],
      dir,
      { YAP_DATABASE_URL: "postgres://u:p@h/d", YAP_S3_SECRET_ACCESS_KEY: "s" },
    );
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Postgres database, files in S3 bucket b");
    expect(envOf(dir)).toMatchObject({ YAP_DB: "postgres", YAP_BLOB: "s3", YAP_S3_SECRET_ACCESS_KEY: "s", YAP_S3_FORCE_PATH_STYLE: "true" });
  });

  it("exits 2 and writes nothing when a required value is missing", async () => {
    const dir = tempDir();
    const r = await yap(["init", "--no-install", "--db", "postgres", "--json"], dir);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(JSON.parse(r.stderr.trim().split("\n").pop()!).error.message).toContain("YAP_DATABASE_URL");
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(existsSync(join(dir, "data"))).toBe(false);
  });

  it("create refuses a missing value before making its directory", async () => {
    const parent = tempDir();
    const r = await yap(["create", "inst", "--storage", "s3"], parent);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--s3-bucket");
    expect(existsSync(join(parent, "inst"))).toBe(false);
  });
});
