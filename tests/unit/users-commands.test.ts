/**
 * `yap users …`: each command's method, path, key and body against a stand-in
 * instance API, what it prints, and the cases that must send no request.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setJsonMode } from "../../src/cli/output.js";
import { cmdUsers } from "../../src/cli/resources.js";
import type { Target } from "../../src/cli/target.js";

interface Seen {
  method?: string;
  url?: string;
  auth?: string;
  body: unknown;
}

let server: Server;
let target: Target;
let seen: Seen[];
let out: string[];
let replies: Array<{ status?: number; body: unknown }>;

beforeEach(async () => {
  seen = [];
  out = [];
  replies = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      });
      const reply = replies.shift() ?? { body: {} };
      res.statusCode = reply.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  target = { baseUrl: `http://127.0.0.1:${port}`, sysKey: () => "yap_sys" };
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((r) => server.close(r));
});

const users = (...argv: string[]) => cmdUsers(target, argv);
const printed = () => out.join("\n");
const sent = (method: string, url: string, body: unknown = null) => ({ method, url, auth: "Bearer yap_sys", body });

const ADA = {
  id: "u1",
  name: "Ada",
  externalId: null,
  deniedCapabilities: [] as string[],
  email: "ada@example.com",
  providerLoginOnly: false,
  createdAt: "2026-01-02T03:04:05.000Z",
};

const SHOWN = [
  "id                  u1",
  "name                Ada",
  "externalId          -",
  "deniedCapabilities  (none)",
  "email               ada@example.com",
  "providerLoginOnly   false",
  "createdAt           2026-01-02T03:04:05.000Z",
].join("\n");

const connectLines = (key: string) => [
  "",
  "Access key (shown once; give it to the person's MCP or REST client):",
  `  ${key}`,
  "",
  "Connect with it:",
  `  MCP  ${target.baseUrl}/mcp  (Authorization: Bearer <key>)`,
  `  REST ${target.baseUrl}/v1`,
];

describe("yap users list", () => {
  it("follows nextCursor to the last page and prints one table", async () => {
    replies = [
      { body: { data: [ADA], nextCursor: "c2" } },
      { body: { data: [{ ...ADA, id: "u2", name: "Bea", email: null, providerLoginOnly: true }], nextCursor: null } },
    ];
    await users("list");
    expect(seen).toEqual([sent("GET", "/v1/users"), sent("GET", "/v1/users?cursor=c2")]);
    const lines = printed().split("\n");
    expect(lines[0]!.split(/\s{2,}/)).toEqual(["ID", "NAME", "EMAIL", "PROVIDER LOGIN ONLY", "CREATED AT"]);
    expect(lines[1]!.split(/\s+/)).toEqual(["u1", "Ada", "ada@example.com", "false", ADA.createdAt]);
    expect(lines[2]!.split(/\s+/)).toEqual(["u2", "Bea", "-", "true", ADA.createdAt]);
    expect(lines).toHaveLength(3);
  });

  it("is the default, and filters by --external-id on every page", async () => {
    replies = [{ body: { data: [], nextCursor: "c2" } }, { body: { data: [], nextCursor: null } }];
    await users("--external-id", "crm 7&x");
    expect(seen.map((s) => s.url)).toEqual([
      "/v1/users?externalId=crm+7%26x",
      "/v1/users?externalId=crm+7%26x&cursor=c2",
    ]);
    expect(printed()).toBe("(none)");
  });

  it("under --json prints every page's rows as one document", async () => {
    replies = [{ body: { data: [ADA], nextCursor: "c2" } }, { body: { data: [ADA], nextCursor: null } }];
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    // The entry sets this from the global flag; cmdUsers never sees --json.
    setJsonMode(true);
    try {
      await users("list");
    } finally {
      setJsonMode(false);
    }
    expect(printed()).toBe("");
    expect(JSON.parse(written.join(""))).toEqual({ data: [ADA, ADA], nextCursor: null });
  });

  it("keeps control characters from a name out of the terminal", async () => {
    replies = [{ body: { data: [{ ...ADA, name: "Ada\u001b[2J\nroot\u009b" }], nextCursor: null } }];
    await users("list");
    expect(printed()).not.toMatch(/[\u001b\u009b]/);
    expect(printed().split("\n")).toHaveLength(2);
  });
});

describe("yap users show", () => {
  it("prints one field per line", async () => {
    replies = [{ body: ADA }];
    await users("show", "u1");
    expect(seen).toEqual([sent("GET", "/v1/users/u1")]);
    expect(printed()).toBe(SHOWN);
  });

  it("comma-joins the denied capabilities", async () => {
    replies = [{ body: { ...ADA, deniedCapabilities: ["manage_keys", "create_spaces"] } }];
    await users("show", "u1");
    expect(printed()).toContain("deniedCapabilities  manage_keys,create_spaces");
  });

  it("passes the API's refusal through in its own words", async () => {
    replies = [{ status: 404, body: { error: { code: "not_found", message: "user nope not found" } } }];
    await expect(users("show", "nope")).rejects.toThrow("user nope not found");
  });
});

describe("yap users create", () => {
  const created = { user: { id: "u1", name: "Ada" }, personalSpaceId: "s1" };

  it("sends only the name when no flag is given, and prints the key once", async () => {
    replies = [{ status: 201, body: { ...created, initialKey: { key: "yk_new" } } }];
    await users("create", "Ada");
    expect(seen).toEqual([sent("POST", "/v1/users", { name: "Ada" })]);
    expect(printed()).toBe(["created user Ada (u1), personal space s1", ...connectLines("yk_new")].join("\n"));
  });

  it("sends every flag", async () => {
    replies = [{ status: 201, body: created }];
    await users(
      "create",
      "Ada",
      "--email",
      "ada@example.com",
      "--external-id",
      "crm-7",
      "--provider-login-only",
      "--deny",
      "manage_keys, create_spaces",
    );
    expect(seen).toEqual([
      sent("POST", "/v1/users", {
        name: "Ada",
        email: "ada@example.com",
        externalId: "crm-7",
        providerLoginOnly: true,
        deniedCapabilities: ["manage_keys", "create_spaces"],
      }),
    ]);
    expect(printed()).toBe(
      [
        "created user Ada (u1), personal space s1",
        "No access key: this user is provider-login-only and logs in through a login provider.",
      ].join("\n"),
    );
  });

  it("says the external id already named a user on a 200 without a key", async () => {
    replies = [{ status: 200, body: created }];
    await users("create", "Someone Else", "--external-id", "crm-7");
    expect(printed()).toBe(
      "a user with that external id already exists: Ada (u1). Nothing was created and no key was issued.",
    );
  });

  it("says the instance makes no key on a 201 without one", async () => {
    replies = [{ status: 201, body: created }];
    await users("create", "Ada", "--external-id", "crm-7");
    expect(printed()).toContain("No access key: this instance accepts only provider login.");
  });
});

describe("yap users update", () => {
  it("sends the email and the whole deny list, then shows the user", async () => {
    replies = [{ body: ADA }];
    await users("update", "u1", "--email", "ada@example.com", "--deny", "manage_keys");
    expect(seen).toEqual([
      sent("PATCH", "/v1/users/u1", { email: "ada@example.com", deniedCapabilities: ["manage_keys"] }),
    ]);
    expect(printed()).toBe(SHOWN);
  });

  it("adds up a repeated --deny rather than keeping the last", async () => {
    replies = [{ body: ADA }];
    await users("update", "u1", "--deny", "manage_keys", "--deny", "create_spaces");
    expect(seen).toEqual([
      sent("PATCH", "/v1/users/u1", { deniedCapabilities: ["manage_keys", "create_spaces"] }),
    ]);
  });

  it("clears with --clear-email and --clear-deny", async () => {
    replies = [{ body: ADA }];
    await users("update", "u1", "--clear-email", "--clear-deny");
    expect(seen).toEqual([sent("PATCH", "/v1/users/u1", { email: null, deniedCapabilities: [] })]);
  });

  it("says what --provider-login-only true does", async () => {
    replies = [{ body: ADA }];
    await users("update", "u1", "--provider-login-only", "true");
    expect(seen).toEqual([sent("PATCH", "/v1/users/u1", { providerLoginOnly: true })]);
    expect(printed()).toBe(
      `${SHOWN}\ntheir keys are refused from now on, and connections made with a key were revoked.`,
    );
  });

  it("adds no line for --provider-login-only false", async () => {
    replies = [{ body: ADA }];
    await users("update", "u1", "--provider-login-only=false");
    expect(seen).toEqual([sent("PATCH", "/v1/users/u1", { providerLoginOnly: false })]);
    expect(printed()).toBe(SHOWN);
  });

  it("adds no line when the API refuses", async () => {
    replies = [{ status: 400, body: { error: { message: "unknown account capability" } } }];
    await expect(users("update", "u1", "--provider-login-only", "true", "--deny", "x")).rejects.toThrow(
      "unknown account capability",
    );
    expect(printed()).toBe("");
  });

  it.each([
    [["u1"]],
    [["u1", "--email", "a@example.com", "--clear-email"]],
    [["u1", "--deny", "manage_keys", "--clear-deny"]],
    [["u1", "--deny", ""]],
    [["u1", "--deny", " , "]],
    [["u1", "--provider-login-only", "yes"]],
    [["u1", "--provider-login-only"]],
    [["u1", "--name", "Eve"]],
    [["--clear-email"]],
  ])("sends no request for %j", async (argv) => {
    await expect(users("update", ...argv)).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});

describe("yap users delete", () => {
  it("sends nothing without --yes", async () => {
    await expect(users("delete", "u1")).rejects.toThrow(
      "this deletes user u1, their personal space and everything in it. Run again with --yes.",
    );
    expect(seen).toEqual([]);
  });

  it("deletes with --yes", async () => {
    await users("delete", "u1", "--yes");
    expect(seen).toEqual([sent("DELETE", "/v1/users/u1")]);
    expect(printed()).toBe("deleted");
  });
});

describe("yap users keys", () => {
  it("lists a user's keys", async () => {
    replies = [
      {
        body: {
          data: [{ id: "k1", name: "default", issuer: "sysadmin", scope: { role: "member" }, createdAt: "t" }],
        },
      },
    ];
    await users("keys", "list", "u1");
    expect(seen).toEqual([sent("GET", "/v1/users/u1/keys")]);
    const lines = printed().split("\n");
    expect(lines[0]!.split(/\s{2,}/)).toEqual(["ID", "NAME", "ISSUER", "SCOPE ROLE", "CREATED AT"]);
    expect(lines[1]!.split(/\s+/)).toEqual(["k1", "default", "sysadmin", "member", "t"]);
  });

  it("issues a key and prints it once with how to connect", async () => {
    replies = [{ status: 201, body: { id: "k2", name: "ci", key: "yk_ci" } }];
    await users("keys", "issue", "u1", "ci");
    expect(seen).toEqual([sent("POST", "/v1/users/u1/keys", { name: "ci" })]);
    expect(printed()).toBe(["issued key ci (k2) for user u1", ...connectLines("yk_ci")].join("\n"));
  });

  it("--role scopes the key", async () => {
    replies = [{ status: 201, body: { id: "k2", name: "ci", key: "yk_ci" } }];
    await users("keys", "issue", "u1", "ci", "--role", "read-only");
    expect(seen).toEqual([sent("POST", "/v1/users/u1/keys", { name: "ci", scope: { role: "read-only" } })]);
  });

  it("passes a refusal to issue through", async () => {
    const message = "the account logs in only with its provider";
    replies = [{ status: 403, body: { error: { message } } }];
    await expect(users("keys", "issue", "u1", "ci")).rejects.toThrow(message);
  });

  it("revokes a key", async () => {
    await users("keys", "revoke", "u1", "k1");
    expect(seen).toEqual([sent("DELETE", "/v1/users/u1/keys/k1")]);
    expect(printed()).toBe("revoked");
  });
});

describe("yap users connections", () => {
  it("lists a user's connected apps", async () => {
    replies = [
      {
        body: {
          data: [{ id: "g1", client: { id: "c", name: "Cursor" }, scope: "role:member", createdAt: "t1", lastUsedAt: "t2" }],
        },
      },
    ];
    await users("connections", "list", "u1");
    expect(seen).toEqual([sent("GET", "/v1/users/u1/oauth-grants")]);
    const lines = printed().split("\n");
    expect(lines[0]!.split(/\s{2,}/)).toEqual(["ID", "CLIENT NAME", "SCOPE", "CREATED AT", "LAST USED AT"]);
    expect(lines[1]!.split(/\s+/)).toEqual(["g1", "Cursor", "role:member", "t1", "t2"]);
  });

  it("revokes one", async () => {
    await users("connections", "revoke", "u1", "g1");
    expect(seen).toEqual([sent("DELETE", "/v1/users/u1/oauth-grants/g1")]);
    expect(printed()).toBe("revoked");
  });
});

describe("yap users usage errors", () => {
  it.each([
    [["nope"]],
    [["keys"]],
    [["keys", "u1"]],
    [["connections", "drop", "u1"]],
    [["show"]],
    [["show", ""]],
    [["show", "u1", "u2"]],
    [["create"]],
    [["create", "Ada", "Lovelace"]],
    [["create", "Ada", "--deny", ""]],
    [["delete", "--yes"]],
    [["delete", "..", "--yes"]],
    [["delete", "u1", "u2", "--yes"]],
    [["keys", "revoke", "u1"]],
    [["keys", "revoke", "u1", ".."]],
    [["keys", "revoke", "u1", "."]],
    [["keys", "issue", "u1"]],
    [["connections", "revoke", "u1", ".."]],
    [["list", "extra"]],
  ])("sends no request for %j", async (argv) => {
    await expect(users(...argv)).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it("keeps an id inside its path segment", async () => {
    await users("keys", "revoke", "u1", "a/b?c");
    expect(seen[0]!.url).toBe("/v1/users/u1/keys/a%2Fb%3Fc");
  });
});
