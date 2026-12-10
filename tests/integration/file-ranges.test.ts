/**
 * Byte ranges on the local-disk download route: 206 slices, 416, the cases
 * that fall back to the whole file, If-Range, HEAD, and the headers a
 * cross-origin player needs to read through the edge.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

const SIZE = 300;
const BYTES = Uint8Array.from({ length: SIZE }, (_, i) => (i * 7) % 256);

describeEachAdapter("file download ranges", (adapter) => {
  let app: TestApp;
  let mcp: McpTestClient;
  let spaceId: string;
  let bundleId: string;
  let url: string;
  let downloadUrl: string;

  const callOne = async (tool: string, params: Record<string, unknown>) => {
    const res = await mcp.call("call", { space_id: spaceId, calls: [{ bundle_id: bundleId, tool, params }] });
    return res.results[0];
  };

  const upload = async (name: string, mime: string, bytes: Uint8Array) => {
    const requested = await callOne("upload_request", { name, mime_type: mime });
    expect((await fetch(requested.result.upload_url, { method: "PUT", body: bytes })).status).toBe(200);
    expect((await callOne("upload_complete", { file_id: requested.result.file_id })).ok).toBe(true);
    const shown = await callOne("show_file", { ref: `file://${requested.result.file_id}` });
    return shown.result as { url: string; download_url: string };
  };

  const get = (target: string, headers: Record<string, string> = {}) => fetch(target, { headers });
  const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    const alice = apiClient(app.baseUrl, a.body.initialKey.key);
    mcp = await connectMcp(app.baseUrl, a.body.initialKey.key);
    spaceId = (await alice.post("/v1/spaces", { name: "Media" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "audio" })).body.id;
    ({ url, download_url: downloadUrl } = await upload("tone.mp3", "audio/mpeg", BYTES));
  });

  afterAll(async () => {
    await mcp.close();
    await app.stop();
  });

  it("sends the whole file without Range, and says ranges are accepted", async () => {
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-length")).toBe(String(SIZE));
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("etag")).toMatch(/^"[^"]+-300-\d+"$/);
    expect(new Date(res.headers.get("last-modified")!).getTime()).not.toBeNaN();
    expect(res.headers.get("cache-control")).toMatch(/^private, max-age=\d+$/);
    expect(await bytesOf(res)).toEqual(BYTES);
  });

  it("serves a closed range as 206 with only those bytes", async () => {
    const res = await get(url, { range: "bytes=0-99" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-99/${SIZE}`);
    expect(res.headers.get("content-length")).toBe("100");
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("content-disposition")).toMatch(/^inline/);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(await bytesOf(res)).toEqual(BYTES.slice(0, 100));
  });

  it("reads only the slice from storage", async () => {
    const whole = vi.spyOn(app.blob, "getStream");
    const ranged = vi.spyOn(app.blob, "getRangeStream");
    try {
      await bytesOf(await get(url, { range: "bytes=10-19" }));
      expect(ranged).toHaveBeenCalledWith(expect.any(String), { start: 10, end: 19 });
      expect(whole).not.toHaveBeenCalled();
    } finally {
      whole.mockRestore();
      ranged.mockRestore();
    }
  });

  it("serves open-ended and suffix ranges", async () => {
    const open = await get(url, { range: "bytes=100-" });
    expect(open.status).toBe(206);
    expect(open.headers.get("content-range")).toBe(`bytes 100-299/${SIZE}`);
    expect(await bytesOf(open)).toEqual(BYTES.slice(100));

    const suffix = await get(url, { range: "bytes=-50" });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes 250-299/${SIZE}`);
    expect(await bytesOf(suffix)).toEqual(BYTES.slice(250));
  });

  it("clamps an end past the last byte", async () => {
    const res = await get(url, { range: "bytes=290-10000" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 290-299/${SIZE}`);
    expect(res.headers.get("content-length")).toBe("10");
    expect(await bytesOf(res)).toEqual(BYTES.slice(290));
  });

  it("answers 416 for a start past the end", async () => {
    const res = await get(url, { range: `bytes=${SIZE}-` });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe(`bytes */${SIZE}`);
    expect((await bytesOf(res)).byteLength).toBe(0);
  });

  it("answers 416 for any range on an empty file", async () => {
    const empty = await upload("empty.bin", "application/octet-stream", new Uint8Array(0));
    const res = await get(empty.url, { range: "bytes=0-" });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */0");
    expect((await get(empty.url)).status).toBe(200);
  });

  it("sends the whole file for a malformed Range or several ranges", async () => {
    for (const range of ["bytes=abc", "bytes=50-10", "bytes=0-10,20-30"]) {
      const res = await get(url, { range });
      expect(res.status, range).toBe(200);
      expect(res.headers.get("content-range"), range).toBeNull();
      expect(await bytesOf(res), range).toEqual(BYTES);
    }
  });

  it("honours a matching If-Range and ignores the range for a stale one", async () => {
    const etag = (await get(url)).headers.get("etag")!;
    const lastModified = (await get(url)).headers.get("last-modified")!;

    const fresh = await get(url, { range: "bytes=0-9", "if-range": etag });
    expect(fresh.status).toBe(206);
    expect(await bytesOf(fresh)).toEqual(BYTES.slice(0, 10));

    const byDate = await get(url, { range: "bytes=0-9", "if-range": lastModified });
    expect(byDate.status).toBe(206);
    await bytesOf(byDate);

    const stale = await get(url, { range: "bytes=0-9", "if-range": '"something-else"' });
    expect(stale.status).toBe(200);
    expect(await bytesOf(stale)).toEqual(BYTES);
  });

  it("keeps the attachment disposition on a 206 with ?download=1", async () => {
    const res = await get(downloadUrl, { range: "bytes=0-9" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="tone.mp3"/);
    await bytesOf(res);
  });

  it("answers HEAD with the GET headers and no body, without opening a stream", async () => {
    const whole = vi.spyOn(app.blob, "getStream");
    const ranged = vi.spyOn(app.blob, "getRangeStream");
    try {
      const res = await fetch(url, { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.get("content-length")).toBe(String(SIZE));
      expect(res.headers.get("content-type")).toBe("audio/mpeg");
      expect(res.headers.get("etag")).toBeTruthy();
      expect((await bytesOf(res)).byteLength).toBe(0);
      expect(whole).not.toHaveBeenCalled();
      expect(ranged).not.toHaveBeenCalled();

      // Range applies to GET only: HEAD still describes the whole file.
      const ranged416 = await fetch(url, { method: "HEAD", headers: { range: `bytes=${SIZE}-` } });
      expect(ranged416.status).toBe(200);
      const rangedHead = await fetch(url, { method: "HEAD", headers: { range: "bytes=0-9" } });
      expect(rangedHead.status).toBe(200);
      expect(rangedHead.headers.get("content-length")).toBe(String(SIZE));
      expect(rangedHead.headers.get("content-range")).toBeNull();
    } finally {
      whole.mockRestore();
      ranged.mockRestore();
    }
  });

  it("refuses a ranged request with a bad token", async () => {
    const bad = url.replace(/token=[^&]+/, "token=nope");
    expect((await get(bad, { range: "bytes=0-9" })).status).toBe(401);
  });

  it("exposes the range headers to cross-origin scripts", async () => {
    const res = await get(url, { range: "bytes=0-9", origin: "https://player.example" });
    await bytesOf(res);
    const exposed = (res.headers.get("access-control-expose-headers") ?? "").toLowerCase().split(/\s*,\s*/);
    for (const header of ["accept-ranges", "content-range", "content-length", "etag"]) {
      expect(exposed).toContain(header);
    }
  });
});
