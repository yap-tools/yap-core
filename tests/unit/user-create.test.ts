/**
 * `yap user create`: prints the new user's key once and how to connect over
 * MCP and REST, and saves nothing. The removed --save creates no user.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cmdUserCreate } from "../../src/cli/resources.js";
import type { Target } from "../../src/cli/target.js";

let server: Server;
let target: Target;
let dir: string;
let cwd: string;
let out: string[];
let bodies: unknown[];
let auth: Array<string | undefined>;
let initialKey: { key: string } | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "yap-user-create-"));
  cwd = process.cwd();
  process.chdir(dir);
  bodies = [];
  auth = [];
  initialKey = { key: "yk_new" };
  server = createServer((req, res) => {
    auth.push(req.headers.authorization);
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(raw ? JSON.parse(raw) : null);
      res.setHeader("content-type", "application/json");
      res.statusCode = 201;
      res.end(JSON.stringify({ user: { id: "u1", name: "bea" }, personalSpaceId: "s1", initialKey }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  target = { baseUrl: `http://127.0.0.1:${port}`, sysKey: () => "yap_sys" };
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(cwd);
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe("cmdUserCreate", () => {
  it("prints the key once and how to connect, with the sysadmin key, and writes no file", async () => {
    await cmdUserCreate(target, ["bea"]);
    expect(auth).toEqual(["Bearer yap_sys"]);
    expect(out.join("\n")).toBe(
      [
        "created user bea (u1), personal space s1",
        "",
        "Access key (shown once; give it to the person's MCP or REST client):",
        "  yk_new",
        "",
        "Connect with it:",
        `  MCP  ${target.baseUrl}/mcp  (Authorization: Bearer <key>)`,
        `  REST ${target.baseUrl}/v1`,
      ].join("\n"),
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it("says so when the instance makes no key", async () => {
    initialKey = undefined;
    await cmdUserCreate(target, ["bea"]);
    expect(out.join("\n")).toContain("No access key: this instance accepts only provider login.");
    expect(out.join("\n")).not.toContain("MCP");
  });

  it("--email sends the address, which invites the user", async () => {
    await cmdUserCreate(target, ["bea", "--email", "bea@example.com"]);
    expect(bodies).toEqual([{ name: "bea", email: "bea@example.com" }]);
  });

  it("refuses the removed --save without creating a user", async () => {
    for (const args of [["bea", "--save"], ["--save", "bea"], ["bea", "--save=true"]]) {
      await expect(cmdUserCreate(target, args)).rejects.toThrow(
        "--save was removed: the CLI no longer acts as a user. Give the printed key to the person's MCP or REST client.",
      );
    }
    expect(auth).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("rejects the removed --no-save flag", async () => {
    await expect(cmdUserCreate(target, ["bea", "--no-save"])).rejects.toThrow();
  });
});
