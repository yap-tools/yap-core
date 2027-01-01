/**
 * What /mcp says on the wire, revision by revision: negotiation, the headers
 * and errors of 2026-07-28, authentication, the body limit, the setting that
 * turns the new revision off, and that no internal error reaches a client.
 */
import { randomUUID } from "node:crypto";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLogger } from "../../src/logger.js";
import { apiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";

const OLDER = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MODERN = "2026-07-28";

async function newKey(app: TestApp): Promise<string> {
  return (await apiClient(app.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Ada" })).body.initialKey.key;
}

interface Answer {
  status: number;
  headers: Headers;
  body: any;
}

interface SendOptions {
  key?: string;
  /** Put the key in the address instead of the Authorization header. */
  inQuery?: boolean;
  /** Replace or, with null, leave out headers of the request. */
  headers?: Record<string, string | null>;
}

async function send(app: TestApp, message: { method: string; params: any }, headers: Record<string, string>, opts: SendOptions): Promise<Answer> {
  const all: Record<string, string | null> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(opts.key && !opts.inQuery ? { authorization: `Bearer ${opts.key}` } : {}),
    ...headers,
    ...opts.headers,
  };
  const res = await fetch(`${app.baseUrl}/mcp${opts.inQuery ? `?key=${opts.key}` : ""}`, {
    method: "POST",
    headers: Object.fromEntries(Object.entries(all).filter((h): h is [string, string] => h[1] !== null)),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: JSON.parse(/^data: (\{.*)$/m.exec(text)?.[1] ?? text) };
}

/** One request as an older client sends it. */
const older = (app: TestApp, method: string, params: any = {}, opts: SendOptions = {}) => send(app, { method, params }, {}, opts);

/** One request as a 2026-07-28 client sends it. */
const modern = (app: TestApp, method: string, params: any = {}, opts: SendOptions = {}) =>
  send(
    app,
    {
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "wire", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    { "mcp-protocol-version": MODERN, "mcp-method": method, ...(params.name || params.uri ? { "mcp-name": params.name ?? params.uri } : {}) },
    opts,
  );

const REVISIONS = [
  ["an older revision", older],
  [MODERN, modern],
] as const;

const initialize = (app: TestApp, version: string, key: string) =>
  older(app, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "wire", version: "1" } }, { key });

describe("MCP protocol revisions", () => {
  let app: TestApp;
  let key: string;
  const logged: unknown[][] = [];

  beforeAll(async () => {
    const sink = { debug() {}, info() {}, log() {}, warn() {}, error: (...args: unknown[]) => void logged.push(args) };
    app = await bootTestApp({}, undefined, createLogger(sink));
    key = await newKey(app);
    const leak = () => Promise.reject(new Error("no such table: secret_things"));
    app.server.mcp.addTool({ name: "broken", description: "Fails.", execute: leak });
    app.server.mcp.addResource({ uri: "ui://yap/broken", name: "broken", description: "Fails.", mimeType: "text/html", load: leak });
  });
  afterAll(() => app.stop());

  it.each(OLDER)("initialize negotiates %s, and advertises only what is used", async (version) => {
    const { status, body } = await initialize(app, version, key);
    expect(status).toBe(200);
    expect(body.result.protocolVersion).toBe(version);
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false } });
    expect(body.result.serverInfo.name).toBe("yap");
    expect(body.result.instructions).toContain("Yap serves navigable context");
  });

  it("initialize answers any other revision with the newest older one", async () => {
    expect((await initialize(app, MODERN, key)).body.result.protocolVersion).toBe("2025-11-25");
  });

  it("server/discover offers 2026-07-28 with the same capabilities, plus events, and the same instructions", async () => {
    const { status, body } = await modern(app, "server/discover", {}, { key });
    expect(status).toBe(200);
    expect(body.result.supportedVersions).toEqual([MODERN]);
    expect(body.result.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/events": {} },
    });
    expect(body.result.instructions).toContain("Yap serves navigable context");
  });

  it("lists the same tools and resources on every revision", async () => {
    for (const method of ["tools/list", "resources/list"]) {
      const [a, b] = [await older(app, method, {}, { key }), await modern(app, method, {}, { key })];
      const list = method === "tools/list" ? "tools" : "resources";
      expect(a.body.result[list].length).toBeGreaterThan(1);
      expect(b.body.result[list]).toEqual(a.body.result[list]);
    }
  });

  it("describes free-form params as open objects", async () => {
    const { tools } = (await older(app, "tools/list", {}, { key })).body.result;
    for (const name of ["artifact_data", "show_widget"]) {
      const { properties } = tools.find((t: any) => t.name === name).inputSchema;
      expect(properties.params).toMatchObject({ type: "object", additionalProperties: {} });
    }
  });

  it.each(["mcp-protocol-version", "mcp-method", "mcp-name"])("refuses a 2026-07-28 request without %s", async (header) => {
    const { status, body } = await modern(app, "tools/call", { name: "whoami" }, { key, headers: { [header]: null } });
    expect(status).toBe(400);
    expect(body.error.code).toBe(-32020);
  });

  it("refuses a header that contradicts the body", async () => {
    const { status, body } = await modern(app, "tools/call", { name: "whoami" }, { key, headers: { "mcp-name": "load" } });
    expect(status).toBe(400);
    expect(body.error.code).toBe(-32020);
  });

  describe.each(REVISIONS)("on %s", (_name, request) => {
    it("answers 401 with the challenge that leads to sign-in, before anything else", async () => {
      for (const bad of [undefined, "yap_not-a-key", TEST_SYSADMIN_KEY]) {
        const { status, headers, body } = await request(app, "tools/list", {}, { key: bad });
        expect(status).toBe(401);
        expect(headers.get("www-authenticate")).toBe(
          `Bearer resource_metadata="${app.baseUrl}/.well-known/oauth-protected-resource/mcp"`,
        );
        expect(body.error.code).toBe("unauthorized");
      }
    });

    it("takes the key from ?key=", async () => {
      const { body } = await request(app, "tools/call", { name: "whoami" }, { key, inQuery: true });
      expect(JSON.parse(body.result.content[0].text).name).toBe("Ada");
    });

    it("reads a 10 MB request, and answers 413 past 12 MiB", async () => {
      const args = (bytes: number) => ({ name: "create_user_doc", arguments: { name: `big ${randomUUID()}`, content: "a".repeat(bytes) } });
      const { body } = await request(app, "tools/call", args(10_000_000), { key });
      const { id } = JSON.parse(body.result.content[0].text);
      const stored = await apiClient(app.baseUrl, key).get(`/v1/user-docs/${id}`);
      expect(stored.body.content).toHaveLength(10_000_000);
      expect((await request(app, "tools/call", args(12 * 1024 * 1024), { key })).status).toBe(413);
    });

    it("answers bad arguments, an unknown tool and a missing resource with their own errors", async () => {
      const bad = (await request(app, "tools/call", { name: "load_space", arguments: {} }, { key })).body.result;
      expect(bad.isError).toBe(true);
      expect(bad.content[0].text).toContain("space_id");
      expect((await request(app, "tools/call", { name: "nope" }, { key })).body.error.code).toBe(-32602);
      expect((await request(app, "resources/read", { uri: "ui://yap/nope" }, { key })).body.error.code).toBe(-32602);
    });

    it("keeps an internal error from the client and logs it", async () => {
      logged.length = 0;
      const tool = await request(app, "tools/call", { name: "broken" }, { key });
      expect(tool.body.result).toMatchObject({ isError: true, content: [{ type: "text", text: "internal: internal error" }] });
      const resource = await request(app, "resources/read", { uri: "ui://yap/broken" }, { key });
      expect(resource.body.error).toEqual({ code: -32603, message: "internal error" });
      expect(JSON.stringify([tool.body, resource.body])).not.toContain("secret_things");
      expect(logged.map((args) => args.join(" "))).toEqual([
        expect.stringMatching(/unhandled MCP tool error[\s\S]*secret_things/),
        expect.stringMatching(/unhandled MCP resource error[\s\S]*secret_things/),
      ]);
    });
  });

  it("asks GET and DELETE for a credential too, then answers 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      expect((await fetch(`${app.baseUrl}/mcp`, { method })).status).toBe(401);
      const res = await fetch(`${app.baseUrl}/mcp`, { method, headers: { authorization: `Bearer ${key}` } });
      expect(res.status).toBe(405);
    }
  });

  it("serves /health, and nothing at /sse, /ready and /ping", async () => {
    const health = await fetch(`${app.baseUrl}/health`);
    expect([health.status, health.headers.get("content-type"), await health.text()]).toEqual([200, "text/plain", "ok"]);
    for (const path of ["/sse", "/ready", "/ping"]) expect((await fetch(`${app.baseUrl}${path}`)).status).toBe(404);
  });
});

describe("YAP_MCP_LEGACY_ONLY", () => {
  /** The revision a client that prefers the newest one ends up on. */
  async function negotiate(app: TestApp, key: string): Promise<string | undefined> {
    const client = new Client({ name: "auto", version: "1" }, { versionNegotiation: { mode: "auto" } });
    const requestInit = { headers: { authorization: `Bearer ${key}` } };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`), { requestInit }));
    try {
      const result: any = await client.callTool({ name: "whoami", arguments: {} });
      expect(JSON.parse(result.content[0].text).name).toBe("Ada");
      return client.getNegotiatedProtocolVersion();
    } finally {
      await client.close();
    }
  }

  it.each([
    ["unset", {}, MODERN],
    ["true", { YAP_MCP_LEGACY_ONLY: "true" }, "2025-11-25"],
  ])("%s: a new client works", async (_name, env: Record<string, string>, revision) => {
    const app = await bootTestApp(env);
    try {
      const key = await newKey(app);
      expect(await negotiate(app, key)).toBe(revision);
      expect((await initialize(app, "2025-06-18", key)).body.result.protocolVersion).toBe("2025-06-18");
      expect((await modern(app, "tools/list")).headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
    } finally {
      await app.stop();
    }
  });

  it("refuses to start on another value", async () => {
    await expect(bootTestApp({ YAP_MCP_LEGACY_ONLY: "yes" })).rejects.toThrow(/YAP_MCP_LEGACY_ONLY/);
  });
});
