/**
 * The artifact widget's own script, run against a small stand-in for the
 * browser: how it opens, the frame it makes, whose messages it takes and what it
 * passes on; and the frame's script against another, joined to the widget: what a
 * page gets as `yap`. What the frame's sandbox and policy stop is the browser's part.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ARTIFACT_LIMITS, ARTIFACT_PAGE_CSP, ARTIFACT_WIDGET } from "../../src/widgets/artifact.js";
import { renderWidget, WIDGETS } from "../../src/widgets/registry.js";

type Any = any;
const PAGE = { id: "a1", name: "Day", description: "d", html: "<h1>Page</h1>", bundle: { name: "Days" }, item_types: [], role: ["read_items"] };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function openWidget(theme: string | undefined = "dark", page: Any = PAGE) {
  const element = (tag: string): Any => ({ tag, style: {}, attributes: {} as Any, setAttribute(k: string, v: string) { this.attributes[k] = v; }, contentWindow: tag === "iframe" ? {} : undefined });
  const root: Any = { children: [], replaceChildren(...c: Any[]) { this.children = c; } };
  const head: Any[] = [];
  const document = {
    getElementById: () => root,
    createElement: element,
    head: { appendChild: (e: Any) => head.push(e) },
  };
  let listeners: Any[] = [];
  const window: Any = {
    __yapHostContext: theme && { theme },
    addEventListener: (_t: string, l: Any) => listeners.push(l),
    removeEventListener: (_t: string, l: Any) => { listeners = listeners.filter((x) => x !== l); },
  };
  const calls: Any[] = [];
  let data: Any;
  // The host: `open` gets the page, everything else waits for its test.
  const request = vi.fn((method: string, params: Any) => {
    const call: Any = { method, name: params.name, args: params.arguments };
    calls.push(call);
    return new Promise((resolve, reject) => {
      call.answer = (body: unknown) => resolve({ content: [{ type: "text", text: JSON.stringify(body) }] });
      call.reply = resolve;
      call.reject = reject;
      if (call.args.op === "open") call.answer(call.args.artifact_id === "gone" ? { ok: false, error: { code: "not_found", message: "artifact gone not found" } } : { ok: true, result: page });
    });
  });
  const announceHeight = vi.fn();
  const fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => "BYTES" }));
  new Function("window", "document", "request", "announceHeight", "onData", "matchMedia", "fetch", ARTIFACT_WIDGET.render)(
    window, document, request, announceHeight, (cb: Any) => { data = cb; }, () => ({ matches: false }), fetch,
  );
  const frame = () => root.children.find((c: Any) => c.tag === "iframe");
  const key = () => /"key":"([0-9a-f]{32})"/.exec(frame().srcdoc)![1];
  const post = (source: unknown, message: Any, port: Any = { postMessage: vi.fn() }) => {
    [...listeners].forEach((l) => l({ source, data: message, ports: [port] }));
    return port;
  };
  return {
    window, head, calls, fetch, announceHeight, frame, key, post,
    deliver: (d: unknown) => data(d),
    host: (method: string, params: unknown) => window.__yapOnHost(`ui/notifications/${method}`, params),
    text: () => root.children.map((c: Any) => (c.hidden ? "" : (c.textContent ?? ""))).join(""),
    /** Opens a1 and hands over the port, as the frame's script does. */
    async start() {
      data({ artifact_id: "a1" });
      await flush();
      const port: Any = post(frame().contentWindow, { yapFrame: key() });
      calls.length = 0;
      let id = 0;
      const ask = (m: Any) => { port.onmessage({ data: { id: ++id, ...m } }); return id; };
      const answer = async (n: number) => { await flush(); return port.postMessage.mock.calls.map((c: Any) => c[0]).find((m: Any) => m.id === n); };
      return { port, ask, answer };
    },
  };
}

/** Two ports that deliver to each other, as a MessageChannel's do. */
function fakeChannel() {
  const port = (): Any => ({ onmessage: null });
  const [port1, port2] = [port(), port()];
  port1.postMessage = (data: Any) => queueMicrotask(() => port2.onmessage({ data }));
  port2.postMessage = (data: Any) => queueMicrotask(() => port1.onmessage({ data }));
  return { port1, port2 };
}

/** Opens a1 and runs the frame's own script joined to the widget: what a page has as `yap`. */
async function openPage(readOutcome: "load" | "error" | "abort" = "load", page: Any = PAGE) {
  const w = openWidget(undefined, page);
  w.deliver({ artifact_id: "a1" });
  await flush();
  w.calls.length = 0;
  const reads: Blob[] = [];
  class FileReader {
    result: string | null = null;
    [handler: string]: Any;
    readAsDataURL(blob: Blob) {
      reads.push(blob);
      void blob.arrayBuffer().then((bytes) => {
        if (readOutcome === "load") this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
        this[`on${readOutcome}`]({ target: this });
      });
    }
  }
  const window: Any = {};
  const observer = class { observe() {} };
  const script = /<script>([\s\S]*?)<\/script>/.exec(w.frame().srcdoc)![1]!;
  // The page's document: what is put in its head, a script "running" as it goes in.
  const inserted: Any[] = [];
  const listeners = new Set<Any>();
  const document: Any = {
    createElement: (tag: string) => ({ tag }),
    head: { appendChild(el: Any) { inserted.push(el); if (/^throw /.test(el.textContent)) [...listeners].forEach((l) => l({ message: `Uncaught Error: ${el.textContent.slice(6)}` })); } },
  };
  new Function("window", "parent", "document", "innerWidth", "addEventListener", "removeEventListener", "requestAnimationFrame", "MessageChannel", "ResizeObserver", "MutationObserver", "FileReader", script)(
    window, { postMessage: (m: Any, _origin: string, [port]: Any[]) => w.post(w.frame().contentWindow, m, port) },
    document, 400, (type: string, l: Any) => { if (type === "error") listeners.add(l); }, (_type: string, l: Any) => listeners.delete(l), () => {}, fakeChannel, observer, observer, FileReader,
  );
  /** Answers the newest call for a file; without bytes, the fetch of them fails. */
  const serveFile = async (bytes: Uint8Array | null, mime_type?: string) => {
    w.fetch.mockResolvedValueOnce({ ok: !!bytes, arrayBuffer: async () => Uint8Array.from(bytes!).buffer } as Any);
    await flush();
    w.calls.at(-1)!.answer({ ok: true, result: { url: "https://files.example/x", mime_type } });
  };
  return { ...w, yap: window.yap, FileReader, reads, serveFile, inserted, raise: (message: string) => [...listeners].forEach((l) => l({ message })) };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("artifact widget: opening", () => {
  it("fetches the page by the id in the result, once", async () => {
    const w = openWidget();
    w.host("tool-input", { arguments: { space_id: "s", bundle_id: "b", artifact: "Day" } });
    w.host("tool-result", { structuredContent: { artifact_id: "a1" } });
    w.deliver({ artifact_id: "a1" });
    w.deliver({ artifact_id: "a2" });
    vi.advanceTimersByTime(5000);
    await flush();
    expect(w.calls.map((c) => [c.method, c.name, c.args])).toEqual([["tools/call", "artifact_data", { artifact_id: "a1", op: "open", params: {} }]]);
  });

  it("opens from the tool's input when a re-mount brings nothing else", async () => {
    for (const args of [{ bundle_id: "b", artifact: "Day" }, JSON.stringify({ bundle_id: "b", artifact: "Day" })]) {
      const w = openWidget();
      w.host("tool-input", { arguments: args });
      expect(w.calls).toHaveLength(0);
      vi.advanceTimersByTime(1500);
      await flush();
      expect(w.calls[0].args).toEqual({ artifact_id: "Day", op: "open", params: { bundle_id: "b" } });
      expect(w.frame()).toBeTruthy();
    }
  });

  it("lets the call's outcome overrule what its input opened, waiting or up", async () => {
    for (const up of [false, true]) {
      for (const [method, params, text] of [["tool-cancelled", {}, "Cancelled."], ["tool-result", { isError: true, content: [{ type: "text", text: "no" }] }, "no"]] as const) {
        const w = openWidget();
        w.host("tool-input", { arguments: { bundle_id: "b", artifact: "Day" } });
        vi.advanceTimersByTime(1500);
        if (up) await flush();
        expect(!!w.frame()).toBe(up);
        w.host(method, params);
        await flush();
        expect(w.frame()).toBeUndefined();
        expect(w.text()).toBe(text);
      }
    }
  });

  it("goes by the result's id when the input's attempt is still waiting or failed, and keeps a page already up", async () => {
    for (const wait of [false, true]) {
      const w = openWidget();
      w.host("tool-input", { arguments: { bundle_id: "b", artifact: "gone" } });
      vi.advanceTimersByTime(1500);
      if (wait) await flush();
      w.host("tool-result", { structuredContent: { artifact_id: "a1" } });
      w.deliver({ artifact_id: "a1" });
      await flush();
      expect(w.calls.map((c) => c.args.artifact_id)).toEqual(["gone", "a1"]);
      expect(w.frame()).toBeTruthy();
    }
    const w = openWidget();
    w.host("tool-input", { arguments: { bundle_id: "b", artifact: "Day" } });
    vi.advanceTimersByTime(1500);
    await flush();
    const frame = w.frame();
    w.host("tool-result", { structuredContent: { artifact_id: "a1" } });
    w.deliver({ artifact_id: "a1" });
    vi.advanceTimersByTime(5000);
    await flush();
    expect(w.frame()).toBe(frame);
    expect(w.calls).toHaveLength(1);
  });

  it("shows a failed or cancelled call in words and opens nothing", async () => {
    const failed = openWidget();
    failed.host("tool-input", { arguments: { bundle_id: "b", artifact: "Day" } });
    failed.host("tool-result", { isError: true, content: [{ type: "text", text: "not_found: no" }] });
    vi.advanceTimersByTime(5000);
    expect(failed.text()).toBe("not_found: no");
    expect(failed.calls).toHaveLength(0);
    const cancelled = openWidget();
    cancelled.host("tool-input", { arguments: { bundle_id: "b", artifact: "Day" } });
    cancelled.host("tool-cancelled", {});
    vi.advanceTimersByTime(5000);
    expect(cancelled.calls).toHaveLength(0);
    const gone = openWidget();
    gone.deliver({ artifact_id: "gone" });
    await flush();
    expect(gone.text()).toContain("artifact gone not found");
  });
});

describe("artifact widget: the frame", () => {
  it("is sandboxed to scripts only, with its policy ahead of everything and the page last", async () => {
    const w = openWidget();
    await w.start();
    expect(w.frame().attributes).toEqual({ sandbox: "allow-scripts" });
    const doc: string = w.frame().srcdoc;
    expect(doc.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PAGE_CSP}"><script>`)).toBe(true);
    expect(doc.endsWith("</script><h1>Page</h1>")).toBe(true);
    expect(doc).toContain('"theme":"dark"');
    expect(ARTIFACT_PAGE_CSP).toMatch(/^default-src 'none'; /);
    expect(ARTIFACT_PAGE_CSP).not.toMatch(/https?:|\*|unsafe-eval|connect-src|frame-src/);
    // Set on the widget's own document, and before the frame existed.
    expect(w.head).toMatchObject([{ httpEquiv: "Content-Security-Policy", content: "frame-src 'none'" }]);
  });

  it("takes one port, from its own frame, with the key", async () => {
    const w = openWidget();
    w.deliver({ artifact_id: "a1" });
    await flush();
    const frame = w.frame().contentWindow;
    expect(w.post({}, { yapFrame: w.key() }).onmessage).toBeUndefined();
    expect(w.post(frame, { yapFrame: "0".repeat(32) }).onmessage).toBeUndefined();
    expect(w.post(frame, {}).onmessage).toBeUndefined();
    expect(w.post(frame, { yapFrame: w.key() }).onmessage).toBeTypeOf("function");
    // A document that replaced the page, even one that learned the key.
    expect(w.post(frame, { yapFrame: w.key() }).onmessage).toBeUndefined();
  });

  it("keeps the html out of the script around it, whatever a name holds", () => {
    const html = renderWidget(ARTIFACT_WIDGET, "client", undefined, "https://yap.example");
    // base, recoverable source and the widget: a stray closing tag would add to these.
    expect(html.match(/<\/script>/g)).toHaveLength(3);
    expect(WIDGETS).not.toHaveProperty("artifact");
  });
});

describe("artifact widget: the page's policy", () => {
  it("asks for no handler attributes to run, and still for inline script elements", () => {
    const directives = ARTIFACT_PAGE_CSP.split("; ");
    expect(directives).toContain("script-src-attr 'none'");
    expect(directives).toContain("script-src 'unsafe-inline'");
  });
});

describe("artifact widget: what it passes on", () => {
  it("only artifact_data, with the id it was opened with", async () => {
    const w = openWidget();
    const { ask, answer } = await w.start();
    const id = ask({ kind: "call", op: "query_items", params: { item_type: "Todos" }, artifact_id: "other", name: "call" });
    expect(w.calls.map((c) => [c.method, c.name, c.args])).toEqual([["tools/call", "artifact_data", { artifact_id: "a1", op: "query_items", params: { item_type: "Todos" } }]]);
    w.calls[0].answer({ ok: true, result: { data: [1] } });
    expect(await answer(id)).toEqual({ id, result: { data: [1] } });
  });

  it("refuses open, a nameless op and any other kind of message", async () => {
    const w = openWidget();
    const { ask, answer } = await w.start();
    for (const op of ["open", undefined, { toString: "open" }]) expect((await answer(ask({ kind: "call", op }))).error.code).toBe("invalid_request");
    ask({ kind: "tools/call", op: "query_items" });
    ask({ jsonrpc: "2.0", method: "tools/call", params: { name: "load" } });
    expect(w.calls).toHaveLength(0);
  });

  it("gives the page the server's error, and one of its own when the host fails", async () => {
    const w = openWidget();
    const { ask, answer } = await w.start();
    const [a, b, c] = [1, 2, 3].map(() => ask({ kind: "call", op: "update_items" }));
    w.calls[0].answer({ ok: false, error: { code: "forbidden", message: "needs edit_items" } });
    w.calls[1].reject({ message: "no" });
    w.calls[2].reply({ isError: true, content: [{ type: "text", text: "unauthorized: x" }] });
    expect((await answer(a!)).error).toMatchObject({ code: "forbidden", message: "needs edit_items" });
    expect((await answer(b!)).error).toMatchObject({ code: "internal", message: "the host refused the call: no" });
    expect((await answer(c!)).error).toMatchObject({ code: "internal", message: "unauthorized: x" });
  });

  it("fetches a file itself, by id or reference, and hands over the bytes", async () => {
    const w = openWidget();
    const { ask, answer } = await w.start();
    for (const file of ["f1", "file://f1"]) {
      const id = ask({ kind: "file", file });
      const call = w.calls.at(-1)!;
      expect(call.args).toEqual({ artifact_id: "a1", op: "show_file", params: { ref: "file://f1" } });
      call.answer({ ok: true, result: { url: "https://files.example/x", mime_type: "image/png" } });
      expect(await answer(id)).toEqual({ id, result: { bytes: "BYTES", type: "image/png" } });
    }
    expect(w.fetch).toHaveBeenCalledWith("https://files.example/x");
  });

  it("limits how many run at once and how many start in a minute", async () => {
    const w = openWidget();
    const { ask, answer } = await w.start();
    const call = () => ask({ kind: "call", op: "list_files" });
    for (let i = 0; i < ARTIFACT_LIMITS.atOnce; i++) call();
    expect((await answer(call())).error.code).toBe("too_many_requests");
    expect(w.calls).toHaveLength(ARTIFACT_LIMITS.atOnce);
    w.calls.forEach((c) => c.answer({ ok: true, result: 1 }));
    await flush();
    while (w.calls.length < ARTIFACT_LIMITS.perMinute) { call(); w.calls.at(-1)!.answer({ ok: true, result: 1 }); await flush(); }
    expect((await answer(call())).error.code).toBe("too_many_requests");
    vi.advanceTimersByTime(60_001);
    call();
    expect(w.calls).toHaveLength(ARTIFACT_LIMITS.perMinute + 1);
  });

  it("follows the page's height and shows its error as text", async () => {
    const w = openWidget();
    const { ask } = await w.start();
    ask({ kind: "height", height: 512 });
    expect(w.frame().style.height).toBe("512px");
    // Every change goes to the host through the bridge's own report.
    w.announceHeight.mockClear();
    ask({ kind: "height", height: 300 });
    expect(w.announceHeight).toHaveBeenCalledTimes(1);
    for (const height of ["1px;position:fixed", -5, 1e9]) ask({ kind: "height", height });
    expect(w.frame().style.height).toBe("10000px");
    ask({ kind: "error", message: "<b>rows</b> is undefined" });
    expect(w.text()).toBe("The page has an error: <b>rows</b> is undefined");
  });
});

describe("artifact page: files", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const refused = (code: string, message: string) => expect.objectContaining({ name: "YapError", code, message });

  it("gives a data URL with the file's bytes and type, by id or reference, from one fetch", async () => {
    for (const ref of ["f1", "file://f1"]) {
      const p = await openPage();
      const url = p.yap.dataURL(ref);
      await p.serveFile(PNG, "image/png");
      expect(await url).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
      expect(p.calls.map((c) => c.args)).toEqual([{ artifact_id: "a1", op: "show_file", params: { ref: "file://f1" } }]);
      expect(p.fetch).toHaveBeenCalledTimes(1);
      expect(p.reads).toHaveLength(1);
    }
  });

  it("rejects a data URL with the file's own error, and reads nothing", async () => {
    const p = await openPage();
    const denied = p.yap.dataURL("f1");
    await flush();
    p.calls[0].answer({ ok: false, error: { code: "forbidden", message: "needs read_files", details: { needs: "read_files" } } });
    await expect(denied).rejects.toEqual(refused("forbidden", "needs read_files"));
    await expect(denied).rejects.toHaveProperty("details", { needs: "read_files" });
    const lost = p.yap.dataURL("f1");
    await p.serveFile(null);
    await expect(lost).rejects.toEqual(refused("bad_gateway", "the file's bytes could not be fetched"));
    expect(p.reads).toHaveLength(0);
  });

  it("rejects when the browser fails or aborts the read", async () => {
    for (const outcome of ["error", "abort"] as const) {
      const p = await openPage(outcome);
      const url = p.yap.dataURL("f1");
      await p.serveFile(PNG, "image/png");
      await expect(url).rejects.toEqual(refused("internal", "the file could not be read"));
    }
  });

  it("still gives a Blob from yap.file", async () => {
    for (const [ref, type] of [["f1", "image/png"], ["file://f1", undefined]] as const) {
      const p = await openPage();
      const file = p.yap.file(ref);
      await p.serveFile(PNG, type);
      const blob: Blob = await file;
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe(type ?? "application/octet-stream");
      expect(Buffer.from(await blob.arrayBuffer()).equals(PNG)).toBe(true);
      expect(p.reads).toHaveLength(0);
      expect(Object.isFrozen(p.yap)).toBe(true);
    }
  });

  it("the guide's fallback gives the same on a runtime without dataURL", async () => {
    const guide = readFileSync(join(import.meta.dirname, "../../docs/artifacts.md"), "utf8");
    const code = /```js\n(async function imageAddress[\s\S]*?)```/.exec(guide)![1]!;
    const p = await openPage();
    const { dataURL: _newer, ...older } = p.yap;
    const run = (yap: unknown) => new Function("yap", "FileReader", `${code}; return imageAddress("f1");`)(yap, p.FileReader);
    const url = run(older);
    await p.serveFile(PNG, "image/png");
    expect(await url).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    expect(await run({ dataURL: async (ref: string) => `own ${ref}` })).toBe("own f1");
  });
});

describe("artifact page: assets", () => {
  const asset = (name: string, mimeType: string, body: Any = {}) => ({ name, revision: 3, mimeType, ...body });
  const page = { ...PAGE, assets: [asset("lib.js", "text/javascript"), asset("base.css", "text/css"), asset("dot.png", "image/png"), asset("face.woff2", "font/woff2")] };
  const open = () => openPage("load", page);
  /** Answers the calls waiting for `name`. */
  const give = async (p: Any, body: Any) => {
    await flush();
    p.calls.at(-1)!.answer(body.error ? { ok: false, ...body } : { ok: true, result: body });
    await flush();
  };

  it("runs a script once, inline, however often it is asked for, from one call for the pinned revision", async () => {
    const p = await open();
    const both = Promise.all([p.yap.script("lib.js"), p.yap.script("lib.js")]);
    await give(p, asset("lib.js", "text/javascript", { text: "answer = 1 // </script>" }));
    await both;
    await p.yap.script("lib.js");
    expect(p.inserted).toEqual([{ tag: "script", textContent: "answer = 1 // </script>" }]);
    expect(p.calls.map((c: Any) => c.args)).toEqual([{ artifact_id: "a1", op: "asset", params: { name: "lib.js", revision: 3 } }]);
    expect(p.fetch).not.toHaveBeenCalled();
  });

  it("puts a style in once, and gives images and fonts as data addresses", async () => {
    const p = await open();
    const style = p.yap.style("base.css");
    await give(p, asset("base.css", "text/css", { text: "p{}" }));
    await style;
    await p.yap.style("base.css");
    expect(p.inserted).toEqual([{ tag: "style", textContent: "p{}" }]);
    for (const [name, type] of [["dot.png", "image/png"], ["face.woff2", "font/woff2"]] as const) {
      const url = p.yap.assetURL(name);
      await give(p, asset(name, type, { base64: "QUJD" }));
      expect(await url).toBe(`data:${type};base64,QUJD`);
      expect(await p.yap.assetURL(name)).toBe(await url);
    }
    expect(p.calls).toHaveLength(3);
    expect(p.fetch).not.toHaveBeenCalled();
  });

  it("refuses a name the artifact did not declare without asking, and an asset of the wrong kind", async () => {
    const p = await open();
    for (const name of ["other.js", "__proto__", "constructor", undefined]) {
      await expect(p.yap.script(name), String(name)).rejects.toMatchObject({ name: "YapError", code: "not_found" });
    }
    for (const op of ["asset", "open"]) await expect(p.yap.call(op, { name: "lib.js", revision: 3 })).rejects.toMatchObject({ code: "invalid_request" });
    expect(p.calls).toHaveLength(0);
    const wrong = expect(p.yap.script("dot.png")).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("yap.assetURL") });
    await give(p, asset("dot.png", "image/png", { base64: "QUJD" }));
    await wrong;
    expect(p.inserted).toEqual([]);
    // The older page, saved without assets.
    await expect((await openPage()).yap.style("base.css")).rejects.toMatchObject({ code: "not_found" });
  });

  it("can try a failed load again, but never runs a script that failed a second time", async () => {
    const p = await open();
    const lost = expect(p.yap.script("lib.js")).rejects.toMatchObject({ code: "internal", message: "damaged" });
    await give(p, { error: { code: "internal", message: "damaged" } });
    await lost;
    const threw = expect(p.yap.script("lib.js")).rejects.toMatchObject({ code: "script_failed", message: "asset lib.js: Error: no" });
    await give(p, asset("lib.js", "text/javascript", { text: "throw no" }));
    await threw;
    await expect(p.yap.script("lib.js")).rejects.toMatchObject({ code: "script_failed" });
    expect(p.inserted).toHaveLength(1);
    // Told to the page, not above it; errors after it are shown again.
    expect(p.text()).toBe("");
    p.raise("later");
    await flush();
    expect(p.text()).toBe("The page has an error: later");
  });
});
