/**
 * Artifact assets over REST and MCP: publishing, pinning, and importing across
 * spaces; what each kind of person may find, read and do; what a caller without
 * access to a source can learn (nothing); and that a page keeps what it was
 * saved with when files, sources and stored bytes change around it.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { importArchive } from "../../src/backup/import.js";
import { createBlobStore, type BlobStore } from "../../src/blob/index.js";
import * as assetsCore from "../../src/core/assets.js";
import { describeEachAdapter, rawAll, rawExec } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";
import { connectApp } from "../helpers/oauth.js";
import { createLogger } from "../../src/logger.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JS = "window.answer = 42; // </script> é";
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const NOWHERE = "00000000-0000-4000-8000-000000000000";
const SOURCE_NOT_FOUND = { code: "not_found", message: "the asset to import was not found, or you have no access to it" };

interface Person {
  id: string;
  key: string;
  api: ApiClient;
  mcp: McpTestClient;
}

describeEachAdapter("artifact assets", (adapter) => {
  let app: TestApp;
  let sysadmin: ApiClient;
  /** Owns the source space. */
  let owner: Person;
  /** Owns the destination space, and may read the source. */
  let importer: Person;
  /** The source: a reader (without edit_bundles) and someone who may only edit files. */
  let fileEditor: Person;
  /** The destination: an editor and a viewer, neither with anything on the source. */
  let destEditor: Person;
  let destViewer: Person;
  let source: { space: string; bundle: string };
  let dest: { space: string; bundle: string };
  let logged: string[];
  const people: Person[] = [];

  const person = async (name: string): Promise<Person> => {
    const { body } = await sysadmin.post("/v1/users", { name });
    const key = body.initialKey.key as string;
    const made = { id: body.user.id as string, key, api: apiClient(app.baseUrl, key), mcp: await connectMcp(app.baseUrl, key) };
    people.push(made);
    return made;
  };
  const place = async (who: Person, name: string) => {
    const space = (await who.api.post("/v1/spaces", { name })).body.id as string;
    return { space, bundle: (await who.api.post(`/v1/spaces/${space}/bundles`, { name: `${name} bundle` })).body.id as string };
  };
  const grant = async (by: Person, bundle: string, to: Person, body: Record<string, unknown>) => {
    const made = await by.api.post(`/v1/bundles/${bundle}/grants`, { userId: to.id, ...body });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  };
  const run = async (who: Person | McpTestClient, at: { space: string; bundle: string }, tool: string, params: Record<string, unknown> = {}) =>
    (await ("mcp" in who ? who.mcp : who).call("call", { space_id: at.space, calls: [{ bundle_id: at.bundle, tool, params }] })).results[0];
  /** A call that must succeed; its result. */
  const ok = async (...args: Parameters<typeof run>) => {
    const answer = await run(...args);
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    return answer.result;
  };
  const upload = async (who: Person, bundle: string, name: string, mime_type: string, bytes: string | Buffer) => {
    const made = (await who.api.post(`/v1/bundles/${bundle}/files/upload-request`, { name, mime_type })).body;
    expect((await fetch(made.upload_url, { method: "PUT", body: bytes as string })).status).toBe(200);
    expect((await who.api.post(`/v1/files/${made.file_id}/complete`, {})).status).toBe(200);
    return made.file_id as string;
  };
  const storageKey = async (assetId: string, revision: number) =>
    (await rawAll<{ storage_key: string }>(app.db, `SELECT storage_key FROM artifact_asset_revisions WHERE asset_id = '${assetId}' AND revision = ${revision}`))[0]!.storage_key;
  const importParams = (extra: Record<string, unknown> = {}) => ({
    source_bundle_id: source.bundle, source_asset: "lib.js", source_revision: 1, name: "copy.js", ...extra,
  });
  const page = async (who: Person, artifact_id: string, op: string, params: Record<string, unknown> = {}) =>
    who.mcp.call("artifact_data", { artifact_id, op, params });
  /** The bytes a page gets for a pinned asset. */
  const load = async (who: Person, artifact: string, name: string) => {
    const { assets } = (await page(who, artifact, "open")).result;
    return page(who, artifact, "asset", { name, revision: assets.find((a: any) => a.name === name).revision });
  };

  beforeAll(async () => {
    logged = [];
    const keep = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    app = await bootTestApp({}, await adapter.makeDb(), createLogger({ debug() {}, info() {}, log() {}, warn: keep, error: keep }));
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    owner = await person("Owner");
    importer = await person("Importer");
    fileEditor = await person("File editor");
    destEditor = await person("Destination editor");
    destViewer = await person("Destination viewer");
    source = await place(owner, "Secret source");
    dest = await place(importer, "Destination");
    await grant(owner, source.bundle, importer, { role: "reader" });
    await grant(owner, source.bundle, fileEditor, { capabilities: ["edit_files", "read_files"], effect: "allow" });
    await grant(importer, dest.bundle, destEditor, { role: "editor" });
    // Any capability opens the bundle; this one reads neither items nor files.
    await grant(importer, dest.bundle, destViewer, { capabilities: ["run_services"], effect: "allow" });
  });

  afterAll(async () => {
    for (const p of people) await p.mcp.close().catch(() => {});
    await app.stop();
  });

  describe("publishing", () => {
    it("takes text, base64 or a file of the bundle, and lists them for everyone on the bundle", async () => {
      const js = await ok(owner, source, "create_asset", { name: "lib.js", content: JS, description: " A library " });
      expect(js).toEqual({
        id: expect.any(String), name: "lib.js", revision: 1, mimeType: "text/javascript", size: Buffer.byteLength(JS), sha256: sha(JS),
        shareable: false, imported: false, createdAt: expect.any(String),
      });
      const png = await owner.api.post(`/v1/bundles/${source.bundle}/assets`, { name: "dot.png", content_base64: PNG.toString("base64") });
      expect(png.status, JSON.stringify(png.body)).toBe(201);
      expect(png.body).toMatchObject({ mimeType: "image/png", size: PNG.length, sha256: sha(PNG), shareable: false });
      const file = await upload(owner, source.bundle, "whatever.bin", "application/font-woff2", "wOF2 font bytes");
      expect(await ok(owner, source, "create_asset", { name: "face", file: `file://${file}` })).toMatchObject({ mimeType: "font/woff2", sha256: sha("wOF2 font bytes") });

      const list = (await ok(importer, source, "list_assets")).data;
      expect(list.map((a: any) => a.name)).toEqual(["dot.png", "face", "lib.js"]);
      expect(list[2]).toEqual({ id: js.id, name: "lib.js", description: "A library", revision: 1, mimeType: "text/javascript", size: js.size, imported: false });
      expect((await importer.mcp.call("load_bundle", { bundle_ids: [source.bundle] })).bundles[0].assets).toEqual(list);
      expect((await importer.api.get(`/v1/bundles/${source.bundle}`)).body.assets).toEqual(list);
      expect((await importer.api.get(`/v1/bundles/${source.bundle}/assets`)).body).toEqual({ data: list });
      expect(await ok(importer, source, "read_asset", { id: "lib.js" })).toEqual({
        name: "lib.js", revision: 1, mimeType: "text/javascript", size: js.size, sha256: sha(JS), text: JS,
      });
      expect((await importer.api.get(`/v1/bundles/${source.bundle}/assets/dot.png/revisions/1`)).body.base64).toBe(PNG.toString("base64"));
      expect(JSON.stringify([list, js])).not.toMatch(/storage|assets\//);
    });

    it("refuses bad names, taken names, unknown types, bytes that are not text and anything too large", async () => {
      const bad: [Record<string, unknown>, string][] = [
        [{ name: "lib.js", content: "x" }, "invalid_request"],
        [{ name: "Lib.js", content: "x" }, "invalid_request"],
        [{ name: "../x.js", content: "x" }, "invalid_request"],
        [{ name: 7, content: "x" }, "invalid_request"],
        [{ name: "a.js" }, "invalid_request"],
        [{ name: "a.js", content: "" }, "invalid_request"],
        [{ name: "a.js", content: "x", content_base64: "eA==" }, "invalid_request"],
        [{ name: "a.js", content_base64: "not base64" }, "invalid_request"],
        [{ name: "a.js", content_base64: Buffer.from([0xff, 0xfe, 0xff]).toString("base64") }, "invalid_request"],
        [{ name: "a.js", content: " \n<!doctype html><p>Sign in" }, "invalid_request"],
        [{ name: "a.png", content: "not an image" }, "invalid_request"],
        [{ name: "a.svg", content: "<html></html>" }, "invalid_request"],
        [{ name: "a.html", content: "x" }, "unsupported_media_type"],
        [{ name: "a.js", content: "x", mime_type: "text/html" }, "unsupported_media_type"],
        [{ name: "a.js", content: "x".repeat(assetsCore.MAX_ASSET_BYTES + 1) }, "payload_too_large"],
        [{ name: "a.js", file: NOWHERE }, "not_found"],
      ];
      for (const [params, code] of bad) {
        expect((await run(owner, source, "create_asset", params)).error?.code, JSON.stringify(params).slice(0, 80)).toBe(code);
      }
      expect((await ok(owner, source, "list_assets")).data).toHaveLength(3);
      const full = await ok(owner, source, "create_asset", { name: "full.js", content: "x".repeat(assetsCore.MAX_ASSET_BYTES) });
      expect(full.size).toBe(assetsCore.MAX_ASSET_BYTES);
      await ok(owner, source, "delete_asset", { id: "full.js" });
      expect((await owner.api.post(`/v1/bundles/${source.bundle}/assets`, { name: "a.js", content: "x", contents: "y" })).status).toBe(400);
    });

    it("two at once under one name make one asset, and revisions at once get numbers of their own", async () => {
      const twins = await Promise.all([1, 2].map(() => owner.api.post(`/v1/bundles/${source.bundle}/assets`, { name: "twin.js", content: "1" })));
      expect(twins.map((t) => t.status).sort()).toEqual([201, 400]);
      const added = await Promise.all([1, 2, 3].map((n) => owner.api.patch(`/v1/bundles/${source.bundle}/assets/twin.js`, { content: `${n}` })));
      expect(added.map((a) => a.body.revision).sort()).toEqual([2, 3, 4]);
      const id = twins.find((t) => t.status === 201)!.body.id;
      // A number is not used again once its revision is gone.
      await ok(owner, source, "delete_asset", { id, revision: 4 });
      expect((await ok(owner, source, "update_asset", { id, content: "5" })).revision).toBe(5);
      const keys = await Promise.all([1, 2, 3, 5].map((n) => storageKey(id, n)));
      await ok(owner, source, "delete_asset", { id });
      for (const key of keys) expect(await app.blob.stat(key)).toBeNull();
      expect(readdirSync(join((app.config.blob as { root: string }).root, source.space, source.bundle, "assets"))).toHaveLength(3);
    });

    it("needs edit_bundles, and read_files for a file: editing files is not enough", async () => {
      const file = await upload(fileEditor, source.bundle, "x.js", "text/javascript", "1");
      for (const who of [fileEditor, importer]) {
        for (const [tool, params] of [
          ["create_asset", { name: "x.js", content: "1" }],
          ["create_asset", { name: "x.js", file }],
          ["update_asset", { id: "lib.js", content: "1" }],
          ["update_asset", { id: "lib.js", description: "mine" }],
          ["share_asset", { id: "lib.js", revision: 1, shareable: true }],
          ["delete_asset", { id: "lib.js" }],
        ] as const) {
          expect((await run(who, source, tool, params)).error, tool).toMatchObject({ code: "forbidden", details: { capability: "edit_bundles" } });
        }
      }
      const publisher = await person("Publisher");
      await grant(owner, source.bundle, publisher, { capabilities: ["edit_bundles"], effect: "allow" });
      expect((await run(publisher, source, "create_asset", { name: "x.js", file })).error).toMatchObject({ code: "forbidden", details: { capability: "read_files" } });
      await ok(publisher, source, "create_asset", { name: "x.js", content: "1" });
      await ok(publisher, source, "delete_asset", { id: "x.js" });
      await expect(run(owner, dest, "list_assets")).rejects.toThrow("not found");
    });

    it("does not follow its file: replaced or deleted, the asset stays", async () => {
      const file = await upload(owner, source.bundle, "style.css", "text/css", "p{color:red}");
      const asset = await ok(owner, source, "create_asset", { name: "style.css", file });
      const [{ storage_key }] = await rawAll<{ storage_key: string }>(app.db, `SELECT storage_key FROM files WHERE id = '${file}'`) as [{ storage_key: string }];
      expect(await storageKey(asset.id, 1)).not.toBe(storage_key);
      // What a direct upload link that is still valid can do.
      await app.blob.put(storage_key, Buffer.from("p{color:evil}"));
      expect((await ok(owner, source, "read_asset", { id: "style.css" })).text).toBe("p{color:red}");
      await ok(fileEditor, source, "delete_file", { id: file });
      expect((await ok(owner, source, "read_asset", { id: "style.css" })).text).toBe("p{color:red}");
    });

    it("logs changes without saying more than which asset", async () => {
      const { next } = await ok(owner, source, "list_events");
      const { id } = await ok(owner, source, "create_asset", { name: "log.js", content: "1" });
      await ok(owner, source, "update_asset", { id, content: "2", description: "d" });
      await ok(owner, source, "share_asset", { id, revision: 2, shareable: true });
      await ok(owner, source, "delete_asset", { id, revision: 1 });
      await ok(owner, source, "delete_asset", { id });
      const { events } = await ok(importer, source, "list_events", { after: next, kinds: ["asset"] });
      expect(events.map((e: any) => [e.entityId, e.op, e.fields])).toEqual([
        [id, "create", null],
        [id, "update", ["description", "revision"]],
        [id, "update", ["shareable"]],
        [id, "update", ["revision"]],
        [id, "delete", null],
      ]);
    });
  });

  describe("pinning", () => {
    const html = "<h1>Page</h1>";
    const assetsOf = async (id: string) => (await ok(owner, source, "get_artifact", { id })).assets.map((a: any) => `${a.name}@${a.revision}`);

    it("pins the newest at save, keeps it through every edit that does not name it, and moves only when told", async () => {
      await ok(owner, source, "create_asset", { name: "pin.js", content: "1" });
      const start = (await ok(owner, source, "list_events")).next;
      const made = await ok(owner, source, "create_artifact", { name: "Pins", description: "d", html, assets: ["pin.js"] });
      expect(made.assets).toEqual([{ name: "pin.js", revision: 1 }]);
      const id = made.id as string;
      await ok(owner, source, "update_asset", { id: "pin.js", content: "2" });

      await ok(owner, source, "patch_artifact", { id, edits: [{ op: "append", content: "!" }] });
      await ok(owner, source, "update_artifact", { id, html: "new", assets: null });
      await owner.api.patch(`/v1/bundles/${source.bundle}/artifacts/${id}`, { description: "e" });
      expect(await assetsOf(id)).toEqual(["pin.js@1"]);
      // Naming it again while adding another is not an upgrade.
      await ok(owner, source, "update_artifact", { id, assets: ["pin.js", { name: "dot.png" }] });
      expect(await assetsOf(id)).toEqual(["dot.png@1", "pin.js@1"]);
      expect((await load(owner, id, "pin.js")).result).toMatchObject({ revision: 1, text: "1" });

      await ok(owner, source, "patch_artifact", { id, edits: [{ op: "append", content: "!" }], assets: [{ name: "pin.js", revision: "latest" }] });
      expect(await assetsOf(id)).toEqual(["pin.js@2"]);
      const back = await owner.api.patch(`/v1/bundles/${source.bundle}/artifacts/${id}`, { edits: [{ op: "append", content: "!" }], assets: [{ name: "pin.js", revision: 1 }] });
      expect(back.body.assets).toEqual([{ name: "pin.js", revision: 1, mimeType: "text/javascript" }]);

      const detail = await ok(owner, source, "get_asset", { id: "pin.js" });
      expect(detail.revisions.map((r: any) => [r.revision, r.usedBy])).toEqual([[2, []], [1, [{ id, name: "Pins" }]]]);
      const { events } = await ok(owner, source, "list_events", { after: start, entity: id });
      expect(events.at(-1).fields).toEqual(["html", "assets"]);
    });

    it("refuses a list it cannot pin, and changes nothing", async () => {
      const before = await ok(owner, source, "get_artifact", { id: "Pins" });
      for (const [assets, code] of [
        ["pin.js", "invalid_request"],
        [["pin.js", "pin.js"], "invalid_request"],
        [[{ name: "pin.js", revision: 0 }], "invalid_request"],
        [[{ name: "pin.js", version: 1 }], "invalid_request"],
        [[null], "invalid_request"],
        [Array.from({ length: 21 }, (_, i) => `a${i}.js`), "invalid_request"],
        [["nope.js"], "not_found"],
        [[{ name: "pin.js", revision: 9 }], "not_found"],
      ] as const) {
        expect((await run(owner, source, "update_artifact", { id: "Pins", html: "lost", assets })).error?.code, JSON.stringify(assets)).toBe(code);
      }
      expect(await ok(owner, source, "get_artifact", { id: "Pins" })).toEqual(before);
      // An asset of another bundle is none of this one's, whoever asks.
      expect((await run(importer, dest, "create_artifact", { name: "x", description: "d", html, assets: ["pin.js"] })).error.code).toBe("not_found");
    });

    it("does not undo another edit's upgrade by naming the asset without a revision", async () => {
      const { id } = await ok(owner, source, "create_artifact", { name: "Raced", description: "d", html, assets: ["pin.js"] });
      const { transact } = await import("../../src/core/events.js");
      await ok(owner, source, "update_artifact", { id, assets: [{ name: "pin.js", revision: 1 }] });
      const stale = await assetsCore.resolvePins(app.db, source.bundle, ["pin.js"], id);
      await ok(owner, source, "update_artifact", { id, assets: [{ name: "pin.js", revision: 2 }] });
      const late = transact(app.db, function* (tx) { yield* assetsCore.writePins(app.db, tx, id, stale); });
      await expect(late).rejects.toMatchObject({ code: "conflict" });
      expect(await assetsOf(id)).toEqual(["pin.js@2"]);
      await ok(owner, source, "delete_artifact", { id });
    });

    it("bounds what one artifact pins together", async () => {
      const names = ["m1.js", "m2.js", "m3.js", "m4.js", "m5.js"];
      for (const name of names) await ok(owner, source, "create_asset", { name, content: "x".repeat(assetsCore.MAX_ASSET_BYTES) });
      expect((await run(owner, source, "create_artifact", { name: "Big", description: "d", html, assets: names })).error.code).toBe("payload_too_large");
      await ok(owner, source, "create_artifact", { name: "Big", description: "d", html, assets: names.slice(0, 4) });
      await ok(owner, source, "delete_artifact", { id: "Big" });
      for (const name of names) await ok(owner, source, "delete_asset", { id: name });
    });

    it("holds on to a pinned revision until no artifact has it", async () => {
      for (const params of [{ id: "pin.js" }, { id: "pin.js", revision: 1 }]) {
        expect((await run(owner, source, "delete_asset", params)).error).toMatchObject({ code: "conflict", details: { artifacts: [{ name: "Pins" }] } });
      }
      await ok(owner, source, "delete_asset", { id: "pin.js", revision: 2 });
      await ok(owner, source, "update_artifact", { id: "Pins", assets: [] });
      await ok(owner, source, "delete_asset", { id: "pin.js" });
      expect(await assetsOf("Pins")).toEqual([]);
    });

    it("gives a page only what it pinned, at the revision it was opened with", async () => {
      await ok(owner, source, "create_asset", { name: "p.js", content: "1" });
      const { id } = await ok(owner, source, "create_artifact", { name: "Loads", description: "d", html, assets: ["p.js"] });
      expect((await page(importer, id, "open")).result.assets).toEqual([{ name: "p.js", revision: 1, mimeType: "text/javascript" }]);
      expect((await load(importer, id, "p.js")).result).toEqual({ name: "p.js", revision: 1, mimeType: "text/javascript", size: 1, sha256: sha("1"), text: "1" });
      expect((await page(importer, id, "asset", { name: "lib.js", revision: 1 })).error.code).toBe("not_found");
      expect((await page(importer, id, "asset", { name: "p.js" })).error.code).toBe("invalid_request");
      expect((await page(destViewer, id, "asset", { name: "p.js", revision: 1 })).error).toEqual({ code: "not_found", message: `artifact ${id} not found` });
      await ok(owner, source, "update_asset", { id: "p.js", content: "2" });
      await ok(owner, source, "update_artifact", { id, assets: [{ name: "p.js", revision: 2 }] });
      expect((await page(importer, id, "asset", { name: "p.js", revision: 1 })).error.code).toBe("conflict");
      for (const op of ["create_asset", "share_asset", "import_asset", "list_assets", "get_asset", "read_asset", "delete_asset"]) {
        expect((await page(owner, id, op)).error.message, op).toContain("unknown op");
      }
    });

    it("refuses bytes that were changed or lost in storage, and says so to the operator", async () => {
      const { id: asset } = await ok(owner, source, "create_asset", { name: "t.js", content: "good" });
      const { id } = await ok(owner, source, "create_artifact", { name: "Tampered", description: "d", html, assets: ["t.js"] });
      await ok(owner, source, "share_asset", { id: asset, revision: 1, shareable: true });
      const key = await storageKey(asset, 1);
      for (const spoil of [() => app.blob.put(key, Buffer.from("evil")), () => app.blob.put(key, Buffer.from("much longer")), () => app.blob.delete(key)]) {
        await spoil();
        logged.length = 0;
        const answers = [
          await load(owner, id, "t.js"),
          await run(owner, source, "read_asset", { id: asset }),
          await run(importer, dest, "import_asset", importParams({ source_asset: asset, name: "t.js" })),
        ];
        for (const { ok: worked, error, result } of answers) {
          expect(worked).toBe(false);
          expect(result).toBeUndefined();
          expect(error).toEqual({ code: "internal", message: 'asset "t.js" revision 1 is missing or damaged in storage, and was not used' });
        }
        expect(logged.filter((l) => l.includes("cannot be used"))).toHaveLength(3);
      }
      expect((await ok(importer, dest, "list_assets")).data).toEqual([]);
    });
  });

  describe("sideloading", () => {
    const URL_OK = "https://cdn.example/npm/lib@1.2.3/dist/lib.umd.min.js";
    const LIB = "var lib = { version: '1.2.3' };";
    const sri = (bytes: string | Buffer, algorithm = "sha384") => `${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;
    let fetched: string[];
    const reply = (body: string | Buffer, type = "text/javascript", headers: Record<string, string> = {}) =>
      () => new Response(body as string, { headers: { ...(type ? { "content-type": type } : {}), ...headers } });
    const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    /** Sideloads with the given answers for a network, by URL; `internal.test` resolves privately. */
    const sideload = (answers: Record<string, () => Response>, input: Record<string, unknown>, config = {}, who = owner) =>
      assetsCore.sideloadAsset(
        {
          db: app.db, blob: app.blob, logger: app.logger, config: { ...app.config, ...config },
          resolver: async (host) => (host === "internal.test" ? ["10.0.0.5"] : ["93.184.216.34"]),
          fetchImpl: (async (url: string) => {
            fetched.push(url);
            return answers[url.split("#")[0]!]?.() ?? new Response("none", { status: 404 });
          }) as unknown as typeof fetch,
        },
        who.id, source.bundle, { url: URL_OK, name: "side.js", ...input } as { url: unknown; name: unknown },
      );
    const state = async () => ({
      assets: (await ok(owner, source, "list_assets")).data,
      files: (await ok(owner, source, "list_files")).data,
      pins: await rawAll(app.db, "SELECT artifact_id, name, revision_id FROM artifact_asset_pins ORDER BY id"),
      blobs: readdirSync((app.config.blob as { root: string }).root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length,
    });
    beforeEach(() => void (fetched = []));

    it("publishes the verified file as a private revision, which pages then load without the address", async () => {
      const before = await state();
      const made = await sideload(
        { "https://cdn.example/go?token=SECRET": redirect(URL_OK), [URL_OK]: reply(LIB, "application/javascript; charset=utf-8") },
        { url: "https://cdn.example/go?token=SECRET#x", integrity: sri(LIB), description: "Lib 1.2.3" },
      );
      expect(made).toEqual({
        id: expect.any(String), name: "side.js", revision: 1, mimeType: "text/javascript", size: LIB.length, sha256: sha(LIB),
        shareable: false, imported: false, createdAt: expect.any(String),
      });
      expect((await state()).files).toEqual(before.files);
      const { id } = await ok(owner, source, "create_artifact", { name: "Sideloads", description: "d", html: "x", assets: ["side.js"] });
      const requests = fetched.length;
      expect((await load(importer, id, "side.js")).result.text).toBe(LIB);
      expect(fetched).toHaveLength(requests);

      // Where it came from is for those who publish here, and never holds the query.
      expect((await ok(owner, source, "get_asset", { id: "side.js" })).revisions[0].sourceUrl).toBe("https://cdn.example/go");
      const seen = await ok(importer, source, "get_asset", { id: "side.js" });
      expect(seen.revisions[0]).not.toHaveProperty("sourceUrl");
      expect(JSON.stringify(await rawAll(app.db, "SELECT * FROM artifact_asset_revisions"))).not.toContain("SECRET");
      expect((await run(importer, dest, "import_asset", importParams({ source_asset: "side.js" }))).error.code).toBe("forbidden");
    });

    it("takes a style, an image or a font without a digest, and holds one that is given", async () => {
      const url = "https://cdn.example/dot.png";
      await expect(sideload({ [url]: reply(PNG, "image/png") }, { url, name: "side.png", integrity: sri("other", "sha256") })).rejects.toMatchObject({ code: "invalid_request" });
      expect(await sideload({ [url]: reply(PNG, "") }, { url, name: "side.png", integrity: sri(PNG, "sha512") })).toMatchObject({ mimeType: "image/png" });
      await ok(owner, source, "delete_asset", { id: "side.png" });
    });

    it("upgrades by the same checks, and moves no page", async () => {
      const next = "https://cdn.example/npm/lib@1.3.0/dist/lib.umd.min.js";
      const answers = { [next]: reply("var lib = 2;") };
      const before = await state();
      for (const input of [{ upgrade: true }, { upgrade: true, integrity: sri(LIB) }, { integrity: sri("var lib = 2;") }]) {
        await expect(sideload(answers, { url: next, ...input }), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_request" });
      }
      expect(await state()).toEqual(before);
      expect(await sideload(answers, { url: next, upgrade: true, integrity: sri("var lib = 2;") })).toMatchObject({ revision: 2, shareable: false });
      expect((await state()).pins).toEqual(before.pins);
    });

    it("publishes nothing when anything is wrong", async () => {
      const before = await state();
      const at = (body: string | Buffer, type?: string, headers?: Record<string, string>) => ({ [URL_OK]: reply(body, type, headers) });
      const js = { name: "bad.js", integrity: sri(LIB) };
      const big = "x".repeat(assetsCore.MAX_ASSET_BYTES + 1);
      const cases: [string, Record<string, () => Response>, Record<string, unknown>, string, object?][] = [
        ["script without a digest", at(LIB), { name: "bad.js" }, "invalid_request"],
        ["script by its answer only", at(LIB), { name: "bad" }, "invalid_request"],
        ["script by mime_type only", at(LIB, "text/plain"), { name: "bad", mime_type: "application/javascript" }, "invalid_request"],
        ["another file", at("var lib = 'evil';"), js, "invalid_request"],
        ["a digest in hex", at(LIB), { ...js, integrity: sha(LIB) }, "invalid_request"],
        ["a cut digest", at(LIB), { ...js, integrity: sri(LIB).slice(0, -8) }, "invalid_request"],
        ["a weak digest", at(LIB), { ...js, integrity: sri(LIB, "sha1") }, "invalid_request"],
        ["two digests", at(LIB), { ...js, integrity: `${sri(LIB)} ${sri("x")}` }, "invalid_request"],
        ["http", {}, { ...js, url: "http://cdn.example/lib.js" }, "invalid_request"],
        ["credentials", {}, { ...js, url: "https://a:b@cdn.example/lib.js" }, "invalid_request"],
        ["a private address", {}, { ...js, url: "https://internal.test/lib.js" }, "forbidden"],
        ["a redirect to a private address", { [URL_OK]: redirect("https://internal.test/lib.js") }, js, "forbidden"],
        ["a redirect to http", { [URL_OK]: redirect("http://cdn.example/lib.js") }, js, "bad_gateway"],
        ["endless redirects", { [URL_OK]: redirect(URL_OK) }, js, "bad_gateway"],
        ["a missing file", {}, js, "bad_gateway"],
        ["a page for a script", at("<!doctype html><html>"), { ...js, integrity: sri("<!doctype html><html>") }, "invalid_request"],
        ["a page for a style", at("<html>Sign in</html>", "text/html"), { name: "bad.css" }, "invalid_request"],
        ["text for an image", at("nope", "image/png"), { name: "bad.png" }, "invalid_request"],
        ["an empty file", at(""), { ...js, integrity: sri("") }, "invalid_request"],
        ["a type no asset has", at("x", "text/html"), { name: "bad" }, "unsupported_media_type"],
        ["a type the instance refuses", at("p{}", "text/css"), { name: "bad.css" }, "unsupported_media_type", { mimeAllowlist: ["image/*"] }],
        ["too large as declared", at(LIB, undefined, { "content-length": "99999999" }), js, "payload_too_large"],
        ["too large as sent", at(big), { ...js, integrity: sri(big) }, "payload_too_large"],
        ["too slow", { [URL_OK]: () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { headers: { "content-type": "text/javascript" } }) }, js, "gateway_timeout", { sideloadTimeoutMs: 50 }],
        ["sideloading switched off", at(LIB), js, "forbidden", { sideloadEnabled: false }],
        ["a taken name", at(LIB), { ...js, name: "side.js" }, "invalid_request"],
        ["an upgrade of nothing", at(LIB), { ...js, upgrade: true }, "not_found"],
      ];
      for (const [what, answers, input, code, config] of cases) {
        await expect(sideload(answers, input, config), what).rejects.toMatchObject({ code });
      }
      // Refused before anything is fetched when the caller's own words show it is script.
      fetched = [];
      await expect(sideload(at(LIB), { name: "bad.js" })).rejects.toThrow(/stop and ask the user/);
      expect(fetched).toEqual([]);
      for (const who of [importer, fileEditor]) {
        await expect(sideload(at(LIB), js, {}, who)).rejects.toMatchObject({ code: "forbidden", details: { capability: "edit_bundles" } });
      }
      await expect(sideload(at(LIB), js, {}, destEditor)).rejects.toMatchObject({ code: "not_found" });
      expect(fetched).toEqual([]);
      expect(await state()).toEqual(before);
    });

    it("is offered over MCP and REST, with how to choose the version and the digest", async () => {
      const spec = (await owner.mcp.call("get_tools", { names: ["sideload_asset"] })).second_tier.sideload_asset;
      for (const rule of ["chart.js@4.4.0/dist/chart.umd.min.js", "Never latest", "tarball", "same download", "stop: do not publish", "upgrade: true"]) {
        expect(spec.description, rule).toContain(rule);
      }
      const params = { url: URL_OK, name: "bad.js" };
      expect((await run(owner, source, "sideload_asset", params)).error.message).toContain("script needs integrity");
      expect((await owner.api.post(`/v1/bundles/${source.bundle}/assets/sideload`, params)).status).toBe(400);
    });
  });

  describe("importing", () => {
    /** What the destination holds: rows and bytes. */
    const destState = async () => ({
      assets: (await ok(importer, dest, "list_assets")).data,
      blobs: existsSync(join((app.config.blob as { root: string }).root, dest.space, dest.bundle, "assets"))
        ? readdirSync(join((app.config.blob as { root: string }).root, dest.space, dest.bundle, "assets")).sort()
        : [],
    });

    it("needs the source's word, even from its own reader", async () => {
      const before = await destState();
      expect((await run(importer, dest, "import_asset", importParams())).error.code).toBe("forbidden");
      expect(await destState()).toEqual(before);
      await ok(owner, source, "share_asset", { id: "lib.js", revision: 1, shareable: true });
      expect((await ok(owner, source, "get_asset", { id: "lib.js" })).revisions[0].shareable).toBe(true);
    });

    it("says the same of a source that is not there and one out of reach, and writes nothing", async () => {
      const libId = (await ok(owner, source, "get_asset", { id: "lib.js" })).id;
      const pngFile = await upload(owner, source.bundle, "private.png", "image/png", PNG);
      const before = await destState();
      logged.length = 0;
      const guesses = [
        importParams(),
        importParams({ source_asset: libId }),
        importParams({ source_asset: "nope.js" }),
        importParams({ source_revision: 99 }),
        importParams({ source_bundle_id: NOWHERE }),
        importParams({ source_bundle_id: NOWHERE, source_asset: libId }),
        importParams({ source_bundle_id: 7 }),
        importParams({ source_asset: pngFile }),
      ];
      for (const params of guesses) {
        expect((await run(destEditor, dest, "import_asset", params)).error, JSON.stringify(params)).toEqual(SOURCE_NOT_FOUND);
        const rest = await destEditor.api.post(`/v1/bundles/${dest.bundle}/assets/import`, params);
        expect([rest.status, rest.body.error]).toEqual([404, SOURCE_NOT_FOUND]);
      }
      // Without the right to write here, the source is not even looked at.
      expect((await run(destViewer, dest, "import_asset", importParams())).error).toMatchObject({ code: "forbidden", details: { capability: "edit_bundles" } });

      // A guessed private file, by every way that takes one.
      for (const who of [destEditor, destViewer]) {
        const viaFile = [await run(who, dest, "show_file", { ref: `file://${pngFile}` }), await run(who, dest, "show_file", { ref: `file://${NOWHERE}` })];
        expect(viaFile.map((a) => a.error)).toEqual([pngFile, NOWHERE].map((id) => ({ code: "not_found", message: `file ${id} not found` })));
        for (const id of [libId, pngFile, "lib.js"]) {
          for (const tool of ["get_asset", "read_asset"]) {
            expect((await run(who, dest, tool, { id })).error, `${tool} ${id}`).toEqual({ code: "not_found", message: `asset ${id} not found` });
          }
        }
      }
      expect((await run(destEditor, dest, "create_asset", { name: "p.png", file: pngFile })).error).toEqual({ code: "not_found", message: `file ${pngFile} not found` });
      for (const path of ["", "/assets", "/assets/lib.js", "/assets/lib.js/revisions/1"]) {
        expect((await destEditor.api.get(`/v1/bundles/${source.bundle}${path}`)).status).toBe(404);
      }
      expect(await destState()).toEqual(before);
      expect(logged.filter((l) => !l.includes("[FastMCP"))).toEqual([]);
    });

    it("needs read_files at the source: seeing the asset there is not enough", async () => {
      const onlyItems = await person("Reads items");
      await grant(owner, source.bundle, onlyItems, { capabilities: ["read_items"], effect: "allow" });
      await grant(importer, dest.bundle, onlyItems, { role: "editor" });
      expect((await run(onlyItems, dest, "import_asset", importParams())).error).toMatchObject({ code: "forbidden", details: { capability: "read_files" } });
    });

    it("is held to the connection's scope, at both ends", async () => {
      const token = async (scope: string) => {
        const client = await connectMcp(app.baseUrl, (await connectApp(app.baseUrl, importer.key, scope)).access_token);
        people.push({ ...importer, mcp: client });
        return client;
      };
      // Reaches the destination only: the source is as if it did not exist.
      const here = await token(`role:manager bundle:${dest.bundle}`);
      expect((await run(here, dest, "import_asset", importParams())).error).toEqual(SOURCE_NOT_FOUND);
      const file = await upload(owner, source.bundle, "seen.txt", "text/plain", "x");
      for (const id of [file, NOWHERE]) {
        expect((await run(here, dest, "show_file", { ref: `file://${id}` })).error).toEqual({ code: "not_found", message: `file ${id} not found` });
      }
      const reads = await token("role:reader");
      expect((await run(reads, dest, "import_asset", importParams())).error).toMatchObject({ code: "forbidden", details: { capability: "edit_bundles", decidedBy: "token_scope" } });
    });

    it("copies the chosen revision, private, and tells only who may read the source where it came from", async () => {
      await ok(owner, source, "update_asset", { id: "lib.js", content: "window.answer = 43" });
      const { next } = await ok(importer, dest, "list_events");
      const copy = await ok(importer, dest, "import_asset", importParams({ description: "Shared" }));
      expect(copy).toMatchObject({ name: "copy.js", revision: 1, sha256: sha(JS), shareable: false, imported: true });
      expect((await ok(destViewer, dest, "read_asset", { id: "copy.js" })).text).toBe(JS);
      expect(await storageKey(copy.id, 1)).toContain(`${dest.space}/${dest.bundle}/`);

      const seen = (await ok(importer, dest, "get_asset", { id: "copy.js" })).revisions[0].source;
      const libId = (await ok(owner, source, "get_asset", { id: "lib.js" })).id;
      expect(seen).toEqual({ spaceId: source.space, bundleId: source.bundle, bundleName: "Secret source bundle", assetId: libId, assetName: "lib.js", revision: 1 });

      const { id: artifact } = await ok(importer, dest, "create_artifact", { name: "Uses copy", description: "d", html: "x", assets: ["copy.js"] });
      for (const who of [destEditor, destViewer]) {
        const everything = JSON.stringify([
          await ok(who, dest, "list_assets"),
          await ok(who, dest, "get_asset", { id: "copy.js" }),
          await ok(who, dest, "read_asset", { id: "copy.js" }),
          await who.mcp.call("load_bundle", { bundle_ids: [dest.bundle] }),
          await who.mcp.call("load"),
          await ok(who, dest, "list_events", { after: next }),
          await ok(who, dest, "get_artifact", { id: artifact }),
          await page(who, artifact, "open"),
          await load(who, artifact, "copy.js"),
          (await who.api.get(`/v1/bundles/${dest.bundle}`)).body,
          (await who.api.get(`/v1/bundles/${dest.bundle}/assets/copy.js`)).body,
        ]);
        expect(everything).toContain('"imported":true');
        for (const secret of [source.space, source.bundle, libId, "Secret source", "lib.js", "newerRevision", '"source":{']) {
          expect(everything, secret).not.toContain(secret);
        }
      }
      const theirs = await ok(owner, source, "list_events", { after: next });
      expect(JSON.stringify(theirs)).not.toContain(dest.bundle);
    });

    it("cannot be passed on without the destination's own word", async () => {
      const third = await place(importer, "Third");
      const params = { source_bundle_id: dest.bundle, source_asset: "copy.js", source_revision: 1, name: "again.js" };
      expect((await run(importer, third, "import_asset", params)).error.code).toBe("forbidden");
      await ok(destEditor, dest, "share_asset", { id: "copy.js", revision: 1, shareable: true });
      expect(await ok(importer, third, "import_asset", params)).toMatchObject({ shareable: false, imported: true });
    });

    it("upgrades only on request, only to a shareable revision, and never moves a page", async () => {
      const upgrade = importParams({ source_revision: 2, upgrade: true });
      const before = await destState();
      expect((await run(importer, dest, "import_asset", upgrade)).error.code).toBe("forbidden");
      await ok(owner, source, "share_asset", { id: "lib.js", revision: 2, shareable: true });
      expect((await ok(importer, dest, "get_asset", { id: "copy.js" })).revisions[0].source.newerRevision).toBe(2);
      expect((await run(importer, dest, "import_asset", { ...upgrade, upgrade: false })).error.code).toBe("invalid_request");
      expect((await run(importer, dest, "import_asset", { ...upgrade, name: "other.js" })).error.code).toBe("not_found");
      expect((await run(destEditor, dest, "import_asset", upgrade)).error).toEqual(SOURCE_NOT_FOUND);
      expect(await destState()).toEqual(before);

      expect(await ok(importer, dest, "import_asset", upgrade)).toMatchObject({ revision: 2, shareable: false, imported: true });
      expect((await load(destViewer, (await ok(importer, dest, "get_artifact", { id: "Uses copy" })).id, "copy.js")).result.text).toBe(JS);
      await ok(destEditor, dest, "update_artifact", { id: "Uses copy", assets: [{ name: "copy.js", revision: 2 }] });
      await ok(destEditor, dest, "update_artifact", { id: "Uses copy", assets: [{ name: "copy.js", revision: 1 }] });
    });

    it("leaves nothing behind when the copy fails or the right is withdrawn while it runs", async () => {
      const before = await destState();
      const env = { db: app.db, config: app.config, logger: app.logger };
      const during = (then: () => Promise<unknown>): BlobStore => ({ ...app.blob, put: async (key, bytes) => { await app.blob.put(key, bytes); await then(); } });
      const attempt = (blob: BlobStore) => assetsCore.importAsset({ ...env, blob }, importer.id, dest.bundle, importParams({ name: "late.js" }));

      await expect(attempt(during(async () => { throw new Error("disk full"); }))).rejects.toThrow("disk full");
      expect(await destState()).toEqual(before);
      await expect(attempt(during(() => ok(owner, source, "share_asset", { id: "lib.js", revision: 1, shareable: false })))).rejects.toMatchObject({ code: "forbidden" });
      expect(await destState()).toEqual(before);
      await ok(owner, source, "share_asset", { id: "lib.js", revision: 1, shareable: true });
      await expect(attempt(during(() => ok(owner, source, "revoke_grant", { user_id: importer.id })))).rejects.toMatchObject(SOURCE_NOT_FOUND);
      expect(await destState()).toEqual(before);
      // A limit lowered since the source was published holds for copies too.
      const small = { ...env, blob: app.blob, config: { ...app.config, maxFileSizeBytes: 10 } };
      await grant(owner, source.bundle, importer, { role: "reader" });
      await expect(assetsCore.importAsset(small, importer.id, dest.bundle, importParams({ name: "late.js" }))).rejects.toMatchObject({ code: "payload_too_large" });
      await ok(owner, source, "revoke_grant", { user_id: importer.id });
      expect(await destState()).toEqual(before);
    });

    it("keeps working copies when access, sharing and at last the source are gone", async () => {
      // The importer lost their access to the source just now.
      expect((await ok(importer, dest, "get_asset", { id: "copy.js" })).revisions.map((r: any) => [r.imported, r.source])).toEqual([[true, undefined], [true, undefined]]);
      await grant(owner, source.bundle, importer, { role: "reader" });
      expect((await ok(importer, dest, "get_asset", { id: "copy.js" })).revisions[0].source.assetName).toBe("lib.js");
      await ok(owner, source, "share_asset", { id: "lib.js", revision: 1, shareable: false });
      expect((await run(importer, dest, "import_asset", importParams({ name: "more.js" }))).error.code).toBe("forbidden");

      const backup = join((app.config.blob as { root: string }).root, "..", `assets-${adapter.dialect}-${process.pid}.tar.gz`);
      const manifest = await exportBackup({ db: app.db, blob: app.blob, trigger: "manual", build: { version: "0.0.0", commit: null }, outPath: backup });
      expect(manifest.tables.artifact_asset_revisions).toBeGreaterThan(3);
      // Only the revision whose bytes an earlier test removed.
      expect(manifest.warnings).toEqual([expect.stringMatching(/^blob missing for asset revision /)]);

      const sourceBlobs = join((app.config.blob as { root: string }).root, source.space, source.bundle);
      expect((await owner.api.delete(`/v1/bundles/${source.bundle}`)).status).toBe(200);
      expect(existsSync(join(sourceBlobs, "assets")) ? readdirSync(join(sourceBlobs, "assets")) : []).toEqual([]);
      const { revisions } = await ok(importer, dest, "get_asset", { id: "copy.js" });
      expect(revisions.map((r: any) => [r.imported, r.source])).toEqual([[true, undefined], [true, undefined]]);
      expect((await run(importer, dest, "import_asset", importParams({ name: "more.js" }))).error).toEqual(SOURCE_NOT_FOUND);
      const artifact = (await ok(importer, dest, "get_artifact", { id: "Uses copy" })).id;
      expect((await load(destViewer, artifact, "copy.js")).result.text).toBe(JS);

      // The restored instance serves the same bytes to the same page.
      const restored = await adapterRestore(backup);
      try {
        const pinned = await assetsCore.pinnedAssetContent(restored.env, artifact, "copy.js", 1);
        expect(pinned).toMatchObject({ sha256: sha(JS), text: JS });
      } finally {
        await restored.close();
      }
    });

    /** Restores into SQLite whatever the archive came from: the suite's Postgres database is in use. */
    async function adapterRestore(archivePath: string) {
      const { createDb } = await import("../../src/db/index.js");
      const db = await createDb({ dialect: "sqlite", path: ":memory:" });
      const config = { ...app.config, blob: { driver: "fs" as const, root: `${archivePath}.blobs` } };
      const blob = await createBlobStore(config);
      await importArchive({ db, blob, archivePath });
      return { env: { db, blob, config }, close: () => db.close() };
    }

    it("goes with its space and its owner, bytes included", async () => {
      const blobRoot = (app.config.blob as { root: string }).root;
      const left = (space: string) => (existsSync(join(blobRoot, space)) ? readdirSync(join(blobRoot, space), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : []);
      const leaver = await person("Leaver");
      const [one, two] = [await place(leaver, "One"), await place(leaver, "Two")];
      for (const at of [one, two]) {
        await ok(leaver, at, "create_asset", { name: "a.js", content: "1" });
        await ok(leaver, at, "create_artifact", { name: "A", description: "d", html: "x", assets: ["a.js"] });
        expect(left(at.space)).toHaveLength(1);
      }
      expect((await leaver.api.delete(`/v1/spaces/${one.space}`)).status).toBe(200);
      expect((await sysadmin.delete(`/v1/users/${leaver.id}`)).status).toBe(200);
      expect([...left(one.space), ...left(two.space)]).toEqual([]);
      expect(await rawAll(app.db, "SELECT id FROM artifact_asset_pins WHERE artifact_id NOT IN (SELECT id FROM artifacts)")).toEqual([]);
    });

    it("leaves no bytes behind when a bundle is deleted while assets are published in it", async () => {
      const root = join((app.config.blob as { root: string }).root, dest.space);
      for (let round = 0; round < 8; round++) {
        const bundle = (await importer.api.post(`/v1/spaces/${dest.space}/bundles`, { name: `Brief ${round}` })).body.id;
        const path = `/v1/bundles/${bundle}/assets`;
        await importer.api.post(path, { name: "a.js", content: "1" });
        const answers = await Promise.all([
          importer.api.patch(`${path}/a.js`, { content: "2" }),
          importer.api.post(path, { name: "b.js", content: "3" }),
          importer.api.delete(`/v1/bundles/${bundle}`),
          importer.api.patch(`${path}/a.js`, { content: "4" }),
        ]);
        expect(answers.map((a) => a.status).filter((s) => ![200, 201, 404].includes(s)), JSON.stringify(answers.map((a) => a.body))).toEqual([]);
        const dir = join(root, bundle);
        expect(existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : []).toEqual([]);
      }
    });

    it("a pin cannot outlive its revision, whatever deletes it", async () => {
      const pinned = "SELECT revision_id FROM artifact_asset_pins";
      await expect(rawExec(app.db, `DELETE FROM artifact_asset_revisions WHERE id IN (${pinned})`)).rejects.toThrow();
    });
  });
});
