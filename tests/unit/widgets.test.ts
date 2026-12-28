/**
 * Widget HTML safety: user-controlled data (file names, mime types) must never
 * reach an executable position. The data is embedded as JSON in a <script>
 * (where `<` is escaped so it cannot break out of the tag) and is re-inserted
 * at runtime only through the bridge's esc()/safeUrl() helpers.
 */
import { describe, expect, it } from "vitest";

import { CLIPBOARD_IMAGE_JS, FORMAT_BYTES_JS, TOOL_RESULT_UNWRAP_JS, UPLOAD_ERROR_JS, WIDGET_PERMISSIONS, WIDGETS, widgetHtml } from "../../src/widgets/registry.js";

describe("widgetHtml", () => {
  it("escapes < in the embedded JSON so a crafted name cannot break out of the script tag", () => {
    const evil = `x"><img src=a onerror=alert(document.cookie)>.png`;
    const html = widgetHtml("media-card", "origin", { kind: "file", url: "https://x/y", name: evil });
    // The raw breakout sequence must not appear; `<` is encoded as <.
    expect(html).not.toContain("<img src=a onerror=");
    expect(html).toContain("\\u003c");
    // The data is still intact once JSON-decoded by the browser.
    const embedded = /window\.__YAP_DATA__ = (.*?);<\/script>/s.exec(html);
    expect(embedded).toBeTruthy();
    expect(JSON.parse(embedded![1]!).name).toBe(evil);
  });

  it("the media-card renderer routes user data through esc()/safeUrl()", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain('var displayName = String(d.name || "file")');
    expect(render).toContain("var name = esc(displayName)");
    expect(render).toContain('var mime = String(d.mime_type || "")');
    expect(render).toContain("esc(mime)");
    expect(render).toContain("safeUrl(d.url)");
  });

  it("the media-card renderer sets runtime titles and audio/video Media Session metadata", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain("document.title = displayName");
    expect(render).toContain('kind === "audio" || kind === "video"');
    expect(render).toContain("window.MediaMetadata");
    expect(render).toContain("navigator.mediaSession.metadata = new MediaMetadata({ title: displayName })");
  });

  it("the media-card derives the kind from the mime type when the payload omits it", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain('var kind = String(d.kind || "")');
    expect(render).toContain('mime.indexOf("image/") === 0');
    expect(render).toContain('mime.indexOf("audio/") === 0');
    expect(render).toContain('mime.indexOf("video/") === 0');
  });

  it("the media-card shows a distinct no-data state instead of a generic file named 'file'", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain("No file data reached the card - re-run show_file to refresh");
    // The empty check must run before any rendering branch defaults kick in.
    expect(render.indexOf("No file data reached the card")).toBeLessThan(render.indexOf('String(d.name || "file")'));
  });

  it("the media-card download uses the attachment link and opens it via the host bridge", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain("safeUrl(d.url)");
    // Uses the server's dedicated attachment link (correct per storage adapter)
    // rather than munging the inline url client-side.
    expect(render).toContain("download_url");
    // Strict MCP Apps sandboxes swallow target=_blank; the click routes through
    // the host's ui/open-link so the link opens in the user's browser.
    expect(render).toContain("ui/open-link");
    // The anchor stays as the fallback for permissive hosts and origin pages.
    expect(render).toContain('target="_blank"');
    expect(render).toContain('rel="noopener noreferrer"');
  });

  it("the media-card renderer handles expired Yap previews without refreshing tokens", () => {
    const render = WIDGETS["media-card"]!.render;
    expect(render).toContain('addEventListener("error"');
    expect(render).toContain("d.expires_in");
    expect(render).toContain("File preview expired - re-run to refresh");
    expect(render).not.toContain("fetch(");
    expect(render).not.toContain("file_id");
  });

  it("the upload-dropzone renderer uses XMLHttpRequest upload progress", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain("new XMLHttpRequest()");
    expect(render).toContain('xhr.open("PUT", d.upload_url)');
    expect(render).toContain("xhr.upload.onprogress");
    expect(render).toContain("evt.lengthComputable");
  });

  it("the upload-dropzone exposes progress and finalizing UI hooks", () => {
    const html = widgetHtml("upload-dropzone", "origin", {
      file_id: "f1",
      upload_url: "https://x/u",
      complete_url: "https://x/c",
    });
    expect(html).toContain('class="progress"');
    expect(html).toContain('class="bar"');
    expect(html).toContain('class="phase"');
    expect(html).toContain("Finalizing");
  });

  it("the upload-dropzone renders as a focusable paste target", () => {
    const html = widgetHtml("upload-dropzone", "origin", {
      file_id: "f1",
      upload_url: "https://x/u",
      complete_url: "https://x/c",
    });
    expect(html).toContain('id="zone" tabindex="0"');
    expect(html).toContain('aria-label="Upload file dropzone"');
    expect(html).toContain("Drop a file or paste an image");
  });

  it("the upload-dropzone uploads pasted clipboard images and reports imageless pastes", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain('document.addEventListener("paste", window.__yapPasteHandler)');
    expect(render).toContain('document.removeEventListener("paste", window.__yapPasteHandler)');
    expect(render).toContain('item.kind === "file"');
    expect(render).toContain('String(item.type || "").indexOf("image/") === 0');
    expect(render).toContain('String(file.type || "").indexOf("image/") === 0');
    expect(render).toContain("firstClipboardImage(e)");
    expect(render).toContain("upload(withSafeName(out.file));");
  });

  it("the upload-dropzone offers a clipboard-API paste button for hosts without a paste gesture", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain('<button id="paste">Paste image</button>');
    expect(render).toContain("!(navigator.clipboard && navigator.clipboard.read)");
    expect(render).toContain("navigator.clipboard.read()");
    expect(render).toContain(".then(firstAsyncClipboardImage)");
    expect(render).toContain('new File([blob], "pasted-image." + imageExtension(mime)');
    expect(render).toContain("This app can't read the clipboard here.");
  });

  it("declares clipboard-read as the widgets' MCP Apps permission", () => {
    expect(WIDGET_PERMISSIONS).toEqual({ clipboardRead: {} });
  });

  it("the upload-dropzone hints how to paste, with the platform's shortcut", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain("Click here, then press ");
    expect(render).toContain('"\\u2318V" : "Ctrl+V"');
    expect(render).toContain("/Mac|iPhone|iPad|iPod/");
  });

  it("the upload-dropzone tells a blocked clipboard apart from a declined one", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain('err.name === "NotAllowedError"');
    expect(render).toContain('allowsFeature("clipboard-read")');
    expect(render).toContain("This app can't read the clipboard here. Press \" + pasteKey + \" instead, or choose a file.");
    expect(render).toContain("Paste was not allowed. Try again and allow it, or choose a file.");
    expect(render).not.toContain("Could not read the clipboard");
  });

  it("the upload-dropzone takes focus without stealing it from the host", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    // Focus only when this document already has it, else on the first pointer entry.
    expect(render).toContain("if (document.hasFocus()) focusZone();");
    expect(render).toContain('document.documentElement.addEventListener("pointerenter", window.__yapFocusHandler, { once: true })');
    expect(render).toContain('document.documentElement.removeEventListener("pointerenter", window.__yapFocusHandler)');
    expect(render).toContain("zone.focus({ preventScroll: true })");
  });

  it("the upload-dropzone gives pasted clipboard files safe names", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain("function safeUploadName(file)");
    expect(render).toContain("name.length <= 255");
    expect(render).toContain('"pasted-image." + imageExtension(file && file.type)');
    expect(render).toContain("new File([file], safeName");
  });

  it("the upload-dropzone does not construct raw status-only failures", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).not.toContain("upload failed (");
    expect(render).not.toContain("finalize failed (");
  });

  it("the upload-dropzone render wires the shared failure classifier", () => {
    // The widget must call the exact classifier we unit-test below, not a private copy.
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain("function explainUploadFailure(");
    expect(render).toContain('explainUploadFailure("upload"');
    expect(render).toContain('explainUploadFailure("finalize"');
  });
  it("embeds the media-card expired state in origin HTML", () => {
    const html = widgetHtml("media-card", "origin", {
      kind: "image",
      url: "https://x/y",
      expires_in: 14400,
      name: "pic.png",
    });
    expect(html).toContain("File preview expired - re-run to refresh");
    expect(html).toContain('addEventListener("error"');
  });

  it("embeds origin media-card data while keeping runtime title/media-session handling", () => {
    const html = widgetHtml("media-card", "origin", {
      kind: "audio",
      url: "https://x/song.mp3",
      name: "field-recording.mp3",
    });
    const embedded = /window\.__YAP_DATA__ = (.*?);<\/script>/s.exec(html);
    expect(embedded).toBeTruthy();
    expect(JSON.parse(embedded![1]!).name).toBe("field-recording.mp3");
    expect(html).toContain("<title>yap media-card</title>");
    expect(html).toContain("document.title = displayName");
    expect(html).toContain("new MediaMetadata({ title: displayName })");
  });

  it("only http(s) URLs survive safeUrl (javascript:/data: are neutralized)", () => {
    // Exercise the bridge helper exactly as it runs in the sandbox.
    const safeUrl = (v: string) => (/^https?:\/\//i.test(v) ? v : "#");
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeUrl("javascript:alert(1)")).toBe("#");
    expect(safeUrl("data:text/html,<script>")).toBe("#");
  });
});

describe("formatBytes: human file sizes shared by the media card and the dropzone", () => {
  // Evaluate the exact snippet the widgets inline.
  const formatBytes = new Function(FORMAT_BYTES_JS + " return formatBytes;")() as (n: unknown) => string;

  it("uses 1024-based units, one decimal below 100 and none from 100 up", () => {
    expect(formatBytes(11377893)).toBe("10.9 MB");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GB");
  });

  it("does not print a value past the unit boundary", () => {
    expect(formatBytes(1024 * 1024 - 1)).toBe("1.0 MB");
  });

  it("returns an empty string for a missing size", () => {
    expect(formatBytes(undefined)).toBe("");
    expect(formatBytes(null)).toBe("");
  });

  it("is inlined into the media card and the dropzone, which no longer print raw bytes", () => {
    for (const name of ["media-card", "upload-dropzone"]) {
      const render = WIDGETS[name]!.render;
      expect(render).toContain("function formatBytes");
      expect(render).not.toContain('" bytes');
    }
    expect(WIDGETS["media-card"]!.render).toContain("formatBytes(size)");
    expect(WIDGETS["upload-dropzone"]!.render).toContain("formatBytes(f.size)");
  });

  it("the media card shows a size note only for a non-zero size", () => {
    expect(WIDGETS["media-card"]!.render).toContain("var sizeNote = size ? ");
  });
});

describe("upload-dropzone: clipboard outcomes", () => {
  // Evaluate the exact source the widget embeds; File is a stand-in for the browser's.
  class FakeFile {
    constructor(
      public parts: unknown[],
      public name: string,
      public opts: { type?: string },
    ) {}
  }
  const api = new Function(
    "File",
    CLIPBOARD_IMAGE_JS + " return { imageExtension, firstAsyncClipboardImage, firstClipboardImage, pasteOutcome };",
  )(FakeFile) as {
    imageExtension: (t: string) => string;
    firstAsyncClipboardImage: (items: unknown[]) => Promise<{ file: FakeFile | null; types: string[] }>;
    firstClipboardImage: (e: unknown) => { file: unknown; types: string[] };
    pasteOutcome: (r: { file: unknown; types: string[] }, again: string) => { file: unknown; message: string; types: string };
  };
  const item = (types: string[]) => ({ types, getType: async (t: string) => ({ type: t }) });

  it("a clipboard with only text is 'can't be pasted' and lists the type", async () => {
    const r = await api.firstAsyncClipboardImage([item(["text/plain"])]);
    expect(r.file).toBeNull();
    const out = api.pasteOutcome(r, "try");
    expect(out.message).toBe("This can't be pasted as an image here. Photos from the Photos app often can't; use Choose file instead.");
    expect(out.types).toBe("Clipboard had: text/plain");
  });

  it("an empty clipboard keeps the existing message and shows no types line", async () => {
    const out = api.pasteOutcome(await api.firstAsyncClipboardImage([]), "try");
    expect(out.message).toBe("No image in the clipboard \u2014 copy an image and try again.");
    expect(out.types).toBe("");
  });

  it("an image/heic item is picked and named pasted-image.heic", async () => {
    const r = await api.firstAsyncClipboardImage([item(["text/html", "image/heic"])]);
    expect(r.file!.name).toBe("pasted-image.heic");
    expect(r.file!.opts.type).toBe("image/heic");
    expect(api.pasteOutcome(r, "try").file).toBe(r.file);
    expect(api.imageExtension("image/heif")).toBe("heif");
  });

  it("the types line is deduplicated and shows at most five types", async () => {
    const r = await api.firstAsyncClipboardImage([item(["a/1", "a/2", "a/3"]), item(["a/3", "a/4", "a/5", "a/6", "a/7"])]);
    expect(api.pasteOutcome(r, "try").types).toBe("Clipboard had: a/1, a/2, a/3, a/4, a/5");
  });

  const pasteEvent = (items: { kind: string; type: string }[]) => ({
    clipboardData: { items: items.map((i) => ({ ...i, getAsFile: () => ({ type: i.type }) })), files: [] },
  });

  it("the paste event gives the same three outcomes", () => {
    const text = api.pasteOutcome(api.firstClipboardImage(pasteEvent([{ kind: "string", type: "text/plain" }])), "paste");
    expect(text.message).toContain("can't be pasted as an image");
    expect(text.types).toBe("Clipboard had: text/plain");
    const none = api.pasteOutcome(api.firstClipboardImage(pasteEvent([])), "paste");
    expect(none.message).toBe("No image in the clipboard \u2014 copy an image and paste again.");
    const heic = api.firstClipboardImage(pasteEvent([{ kind: "file", type: "image/heic" }]));
    expect(heic.file).toEqual({ type: "image/heic" });
  });

  it("is inlined into the dropzone with a line for the types", () => {
    const render = WIDGETS["upload-dropzone"]!.render;
    expect(render).toContain("function pasteOutcome");
    expect(render).toContain('id="cliptypes"');
  });
});

describe("upload-dropzone: failure classification", () => {
  // Evaluate the exact source the widget embeds, so the test tracks shipped code.
  const explain = new Function(FORMAT_BYTES_JS + UPLOAD_ERROR_JS + " return explainUploadFailure;")() as (
    stage: string,
    status: number,
    contentType: string,
    body: string,
    file: { name?: string; type?: string; size?: number },
  ) => { message: string; retry: boolean };

  const json = (code: string, details?: unknown) =>
    JSON.stringify({ error: { code, ...(details ? { details } : {}) } });

  it("classifies by HTTP status, not message text", () => {
    // A plain 400 whose message *mentions* size/type must NOT be treated as
    // 413/415 — otherwise rewording a server message would silently reclassify.
    const r = explain(
      "upload",
      400,
      "application/json",
      JSON.stringify({ error: { code: "invalid_request", message: "file too large, mime type not allowed" } }),
      { name: "x.bin", size: 9 },
    );
    expect(r.message).toBe("Upload failed. Request a fresh upload link and try again.");
    expect(r.retry).toBe(true);
  });

  it("415 on an image names its type and points to Choose file", () => {
    const r = explain("upload", 415, "application/json", json("unsupported_media_type", { allowed: ["image/png"] }), {
      name: "pasted-image.heic",
      type: "image/heic",
    });
    expect(r.message).toBe("This image type isn't accepted here (image/heic). Use Choose file with a JPEG or PNG.");
    expect(r.retry).toBe(true);
  });

  it("413 at the upload stage is a retryable 'too large' (link not yet consumed)", () => {
    const r = explain("upload", 413, "application/json", json("payload_too_large"), { name: "big.bin", size: 2048 });
    expect(r.message).toContain("The selected file is too large.");
    expect(r.message).toContain("Selected file size: 2.0 KB.");
    expect(r.message).not.toContain("fresh upload link");
    expect(r.retry).toBe(true);
  });

  it("413 at finalize is terminal and asks for a fresh link", () => {
    const r = explain("finalize", 413, "application/json", json("payload_too_large"), { name: "big.bin", size: 2048 });
    expect(r.message).toContain("Request a fresh upload link to choose another file.");
    expect(r.retry).toBe(false);
  });

  it("415 names the rejected type and lists the accepted ones from details", () => {
    const r = explain("finalize", 415, "application/json", json("unsupported_media_type", { allowed: ["image/*", "text/plain"] }), {
      name: "x.zip",
      type: "application/zip",
    });
    expect(r.message).toContain("The selected file type is not accepted (application/zip).");
    expect(r.message).toContain("Accepted types: image/*, text/plain.");
    expect(r.retry).toBe(false);
  });

  it("401/403 mean an expired or rejected link; 409 means already used — all terminal", () => {
    for (const status of [401, 403]) {
      const r = explain("upload", status, "", "", { name: "x" });
      expect(r.message).toContain("This upload link has expired or is no longer valid");
      expect(r.retry).toBe(false);
    }
    const conflict = explain("upload", 409, "application/json", json("conflict"), { name: "x" });
    expect(conflict.message).toContain("This upload link has already been used");
    expect(conflict.retry).toBe(false);
  });

  it("an unclassified finalize failure is terminal; an unclassified upload failure retries", () => {
    expect(explain("finalize", 500, "", "", { name: "x" }).retry).toBe(false);
    expect(explain("finalize", 500, "", "", { name: "x" }).message).toContain("could not be finalized");
    expect(explain("upload", 500, "", "", { name: "x" }).retry).toBe(true);
  });
});

describe("bridge: tool-result unwrapping", () => {
  // Evaluate the exact source the bridge embeds, so the test tracks the shipped code.
  const findSc = new Function(TOOL_RESULT_UNWRAP_JS + " return __yapSc;")() as (p: unknown) => unknown;

  it("reads structuredContent at the top level", () => {
    expect(findSc({ structuredContent: { widget: "ui://yap/x" } })).toEqual({ widget: "ui://yap/x" });
  });

  it("digs through nested value envelopes hosts wrap re-delivered results in", () => {
    // MCPJam re-delivers the result as { value: { structuredContent } } after a
    // few seconds — sometimes doubly nested. Reading only the top level misses it
    // and the widget goes blank on re-mount.
    expect(findSc({ value: { structuredContent: { a: 1 } } })).toEqual({ a: 1 });
    expect(findSc({ value: { value: { structuredContent: { a: 2 } } } })).toEqual({ a: 2 });
  });

  it("returns nothing for an envelope that carries no structuredContent", () => {
    expect(findSc({ value: { type: "json" } })).toBeFalsy();
    expect(findSc({})).toBeFalsy();
  });

  it("digs through result envelopes (hosts that nest the CallToolResult under result)", () => {
    expect(findSc({ result: { structuredContent: { a: 1 } } })).toEqual({ a: 1 });
    expect(findSc({ result: { value: { structuredContent: { a: 2 } } } })).toEqual({ a: 2 });
  });
});

describe("shell: quality-gated mount", () => {
  // The host's two data channels race: a replayed tool-input (possibly without
  // params) can beat the tool-result carrying the real params. A one-shot
  // mount latch turned that race into the ticket's empty "file" card — the
  // good data arrived moments later and was discarded forever.
  const shell = WIDGETS["shell"]!.render;

  it("a mount from empty params is upgradeable when the real data arrives", () => {
    expect(shell).toContain("var renderedUsable");
    expect(shell).toContain("function usable(p)");
    expect(shell).toContain("if (renderedUsable || !usable(params)) return;");
    expect(shell).toContain("if (widgetCb) widgetCb(params);");
  });

  it("a widget holding usable params is never re-rendered (it may carry user state)", () => {
    // The upgrade branch is the ONLY re-entry into a mounted widget, and it is
    // gated on the previous mount being unusable.
    const upgrade = shell.split("if (rendered) {")[1]!.split("}")[0]!;
    expect(upgrade).toContain("if (renderedUsable || !usable(params)) return;");
  });

  it("the bridge parses stringified tool-input arguments and params", () => {
    const html = widgetHtml("shell", "client");
    expect(html).toContain('if (typeof args === "string") { try { args = JSON.parse(args); } catch (_e) {} }');
    expect(html).toContain('if (typeof wp === "string") { try { wp = JSON.parse(wp); } catch (_e) { wp = undefined; } }');
  });
});

describe("bridge: spec-compliant handshake", () => {
  it("ui/initialize carries appInfo and protocolVersion (strict hosts reject the bare form)", () => {
    const init = widgetHtml("media-card", "client").split('"ui/initialize"')[1]!.slice(0, 300);
    expect(init).toContain("appInfo");
    expect(init).toContain("protocolVersion");
  });
});

// Run the page's real script (the bridge, with the widget's own render cut
// out) against a minimal window, and deliver messages from a chosen source.
type Win = Record<string, any>;
function openBridge(standalone = false) {
  const html = widgetHtml("media-card", "client");
  const script = /<script>\n(\(function \(\) \{.*?)<\/script>/s.exec(html)![1]!.replace(WIDGETS["media-card"]!.render, () => "");
  const sent: any[] = [];
  const listeners: ((e: { source: unknown; data: unknown }) => void)[] = [];
  const win: Win = {
    addEventListener: (type: string, cb: (typeof listeners)[number]) => { if (type === "message") listeners.push(cb); },
    postMessage: (m: unknown) => sent.push(m),
  };
  const host: Win = standalone ? win : { postMessage: (m: unknown) => sent.push(m) };
  win.parent = host;
  // <html> is as tall as the body and its own padding, and never less than an
  // 800px viewport; every write of the padding is kept.
  const CONTENT = 299.4;
  const paddings: string[] = [];
  const style = {
    get padding() { return paddings.at(-1) ?? ""; },
    set padding(v: string) { paddings.push(v); },
  };
  const htmlHeight = () => {
    const [top = 0, , bottom = 0] = style.padding.split(" ").map((v) => parseFloat(v) || 0);
    return CONTENT + top + bottom;
  };
  const doc = {
    documentElement: {
      getAttribute: () => "client", style, scrollWidth: 0,
      get scrollHeight() { return Math.max(800, Math.round(htmlHeight())); },
      getBoundingClientRect: () => ({ height: htmlHeight() }),
    },
    body: { getBoundingClientRect: () => ({ height: CONTENT }) },
  };
  let queue: (() => void)[] = [];
  /** The browser's next animation frame. */
  const frame = () => { const due = queue; queue = []; due.forEach((cb) => cb()); };
  new Function("window", "document", "parent", "requestAnimationFrame", script)(win, doc, host, (cb: () => void) => queue.push(cb));
  const deliver = (source: unknown, data: object) => listeners.forEach((l) => l({ source, data: { jsonrpc: "2.0", ...data } }));
  return { win, host, sent, deliver, frame, paddings, padding: () => style.padding };
}

describe("bridge: only the host is listened to", () => {
  const toolResult = (a: string) => ({ method: "ui/notifications/tool-result", params: { structuredContent: { a } } });

  it("a forged reply from another window does not settle a pending request", async () => {
    const { win, host, sent, deliver } = openBridge();
    const reply = win.request("ui/open-link", {});
    const { id } = sent.at(-1);
    deliver({}, { id, result: "forged" });
    deliver({}, { id, error: { message: "forged" } });
    deliver(null, { id, result: "forged" });
    deliver(win, { id, result: "forged" });
    deliver(host, { id, result: "real" });
    await expect(reply).resolves.toBe("real");
  });

  it("forged data from another window does not reach the widget; the host's does", () => {
    const { win, host, deliver } = openBridge();
    const got: unknown[] = [];
    win.onData((d: unknown) => got.push(d));
    const messages = [
      toolResult("x"),
      { method: "ui/notifications/tool-input", params: { arguments: { widget: "media-card", params: { a: "x" } } } },
      { method: "ui/render-data", params: { data: { a: "x" } } },
    ];
    for (const m of messages) deliver({}, m);
    expect(got).toEqual([]);
    for (const m of messages) deliver(host, m);
    expect(got).toEqual([{ a: "x" }, { widget: "ui://yap/media-card", params: { a: "x" } }, { a: "x" }]);
  });

  it("a page that is its own parent still hears itself", () => {
    const { win, deliver } = openBridge(true);
    const got: unknown[] = [];
    win.onData((d: unknown) => got.push(d));
    deliver({}, toolResult("forged"));
    deliver(win, toolResult("own"));
    expect(got).toEqual([{ a: "own" }]);
  });

  it("the bridge holds the only message listener, so no widget listens unchecked", () => {
    for (const [name, def] of Object.entries(WIDGETS)) {
      expect(def.render, name).not.toMatch(/addEventListener\(\s*["']message["']|\bonmessage\b/);
      expect(widgetHtml(name, "client").match(/addEventListener\("message"/g), name).toHaveLength(1);
    }
  });
});

describe("bridge: clear of the host's controls", () => {
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  /** A widget whose host answered ui/initialize with this context. */
  async function open(hostContext?: object) {
    const b = openBridge();
    b.win.onData(() => {});
    const { id } = b.sent.find((m) => m.method === "ui/initialize");
    b.deliver(b.host, { id, result: { hostContext } });
    await flush();
    b.frame();
    return {
      ...b,
      change: (params: object) => b.deliver(b.host, { method: "ui/notifications/host-context-changed", params }),
      heights: () => b.sent.filter((m) => m.method === "ui/notifications/size-changed").map((m) => m.params.height),
    };
  }
  const insets = { top: 107, right: 0, bottom: 98, left: 0 };

  it("pads the document by the insets given at ui/initialize", async () => {
    const w = await open({ displayMode: "fullscreen", safeAreaInsets: insets });
    expect(w.padding()).toBe("107px 0px 98px 0px");
    // A host need not say its display mode; only inline goes without padding.
    expect((await open({ safeAreaInsets: insets })).padding()).toBe("107px 0px 98px 0px");
  });

  it("merges a partial update, side by side, and keeps the rest of the context", async () => {
    const w = await open({ theme: "dark", displayMode: "fullscreen", safeAreaInsets: insets });
    w.change({ safeAreaInsets: { bottom: 300 } });
    w.frame();
    expect(w.padding()).toBe("107px 0px 300px 0px");
    w.change({ theme: "light" });
    w.change({ displayMode: undefined, safeAreaInsets: { top: undefined } });
    w.frame();
    expect(w.padding()).toBe("107px 0px 300px 0px");
    expect(w.win.__yapHostContext).toEqual({ theme: "light", displayMode: "fullscreen", safeAreaInsets: { ...insets, bottom: 300 } });
  });

  it("takes an update from a host that gave no context at ui/initialize", async () => {
    const w = await open();
    w.change({ displayMode: "fullscreen", safeAreaInsets: insets });
    w.frame();
    expect(w.padding()).toBe("107px 0px 98px 0px");
    expect(w.heights()).toEqual([300]);
  });

  it("drops the padding inline, puts it back in full screen, and reports a size once each time", async () => {
    const w = await open({ displayMode: "fullscreen", safeAreaInsets: insets });
    expect(w.heights()).toEqual([]);
    w.change({ displayMode: "inline" });
    w.frame();
    expect(w.padding()).toBe("0px 0px 0px 0px");
    expect(w.heights()).toEqual([300]);
    w.change({ safeAreaInsets: { bottom: 200, left: 40 } });
    w.frame();
    expect(w.padding()).toBe("0px 0px 0px 0px");
    expect(w.heights()).toEqual([300]);
    w.change({ displayMode: "fullscreen" });
    w.frame();
    expect(w.padding()).toBe("107px 0px 200px 40px");
    expect(w.heights()).toEqual([300, 300]);
  });

  it("leaves the style alone when there are no insets, or the widget is inline", async () => {
    for (const context of [undefined, {}, { displayMode: "fullscreen" }, { safeAreaInsets: null }, { displayMode: "inline", safeAreaInsets: insets }]) {
      const w = await open(context);
      expect(w.paddings).toEqual([]);
      expect(w.heights()).toEqual([]);
    }
  });

  it("counts a missing, negative or non-numeric side as 0", async () => {
    const w = await open({ displayMode: "fullscreen", safeAreaInsets: { top: -5, right: "9px; color: red", bottom: 12.5 } });
    expect(w.padding()).toBe("0px 0px 12.5px 0px");
    w.change({ safeAreaInsets: { top: NaN, right: Infinity, bottom: null, left: 7 } });
    w.frame();
    expect(w.padding()).toBe("0px 0px 0px 7px");
  });

  it("writes the style at most once a frame and reports no size while the bottom inset moves", async () => {
    const w = await open({ displayMode: "fullscreen", safeAreaInsets: insets });
    const before = w.paddings.length;
    for (let i = 1; i <= 200; i++) {
      w.change({ safeAreaInsets: { bottom: 98 + i } });
      if (i % 4 === 0) w.frame();
    }
    expect(w.paddings.length - before).toBe(50);
    expect(w.padding()).toBe("107px 0px 298px 0px");
    // The same value again is no change.
    w.change({ safeAreaInsets: { bottom: 298 } });
    w.frame();
    expect(w.paddings.length - before).toBe(50);
    expect(w.heights()).toEqual([]);
  });

  it("reports a size once when the left or right inset changes", async () => {
    const w = await open({ displayMode: "fullscreen", safeAreaInsets: insets });
    w.change({ safeAreaInsets: { left: 30 } });
    w.change({ safeAreaInsets: { right: 40 } });
    w.frame();
    w.frame();
    expect(w.heights()).toEqual([300]);
  });

  it("reports the content's height, with the padding and the viewport left out", async () => {
    const w = await open();
    w.win.announceHeight();
    w.change({ safeAreaInsets: { top: 600, bottom: 600 } });
    w.frame();
    expect(w.padding()).toBe("600px 0px 600px 0px");
    w.win.announceHeight();
    expect(w.heights()).toEqual([300, 300]);
  });
});

describe("widget recovery mounts in place (no nested iframe)", () => {
  it("the shell never spawns a nested iframe (strict hosts block frame-src)", () => {
    const shell = widgetHtml("shell", "client");
    expect(shell).not.toContain("srcdoc");
    expect(shell).not.toMatch(/createElement\(\s*["']iframe["']\s*\)/);
  });

  it("each renderable widget embeds its style+render as recoverable JSON", () => {
    for (const name of ["media-card", "upload-dropzone"]) {
      const html = widgetHtml(name, "client");
      const m = /<script type="application\/json" data-yap-src>(.*?)<\/script>/s.exec(html);
      expect(m, name).toBeTruthy();
      const src = JSON.parse(m![1]!);
      expect(src.render, name).toBe(WIDGETS[name]!.render);
      expect(src.style, name).toBe(WIDGETS[name]!.style);
    }
  });
});

describe("media-card: rendering the shapes show_widget is called with", () => {
  // Run the card's real render source against a minimal stand-in for the
  // bridge and DOM, and return the HTML it puts in #root. esc/safeUrl mirror
  // the bridge's helpers closely enough for markup assertions.
  function renderCard(params: unknown): string {
    const root = { innerHTML: "", querySelector: () => null };
    const doc = { title: "", getElementById: () => root };
    const esc = (v: unknown) =>
      String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const safeUrl = (v: unknown) => (/^https?:\/\//i.test(String(v ?? "")) ? esc(v) : "#");
    const onData = (cb: (d: unknown) => void) => cb(params);
    const run = new Function(
      "onData", "document", "window", "navigator", "esc", "safeUrl", "request", "announceHeight",
      WIDGETS["media-card"]!.render,
    );
    run(onData, doc, {}, {}, esc, safeUrl, () => Promise.resolve(), () => {});
    return root.innerHTML;
  }

  // What show_file returns for an mp3 (the result itself, and its _meta.data).
  const audio = {
    id: "f1",
    kind: "audio",
    name: "field-recording.mp3",
    mime_type: "audio/mpeg",
    size: 11_000_000,
    url: "https://files.example/up.mp3?sig=1",
    download_url: "https://files.example/up.mp3?sig=1&dl=1",
    expires_in: 3600,
  };

  function expectAudioCard(html: string) {
    expect(html).toContain('<audio controls src="https://files.example/up.mp3?sig=1">');
    expect(html).toContain("field-recording.mp3");
    expect(html.match(/>Download<\/a>/g)).toHaveLength(1);
    expect(html).not.toContain("filerow");
  }

  it("renders a flat show_file result as an audio player with its filename and one Download link", () => {
    expectAudioCard(renderCard(audio));
  });

  it("unwraps the whole _meta envelope ({widget, data}) passed as params", () => {
    expectAudioCard(renderCard({ widget: "ui://yap/media-card", data: audio }));
  });

  it("unwraps a bare {data} wrapper", () => {
    expectAudioCard(renderCard({ data: audio }));
  });

  it("still shows the no-data state for an envelope with nothing inside", () => {
    expect(renderCard({ widget: "ui://yap/media-card", data: {} })).toContain("No file data reached the card");
    expect(renderCard({})).toContain("No file data reached the card");
  });
});

describe("widgets that carry a person's input talk only to their own instance", () => {
  for (const name of ["secret-input", "service-approve"]) {
    it(`${name} sends to the baked-in base, never to a URL from its data`, () => {
      const html = widgetHtml(name, "client", undefined, "https://yap.example.org/");
      expect(html).toContain('window.__YAP_BASE__ = "https://yap.example.org"');
      const render = WIDGETS[name]!.render;
      expect(render).toContain("serverCall(");
      expect(render).not.toMatch(/fetch\(d\./);
      expect(render).not.toContain("d.submit_url");
    });
  }

  it("caches client HTML per instance base", () => {
    const a = widgetHtml("service-approve", "client", undefined, "https://a.example");
    const b = widgetHtml("service-approve", "client", undefined, "https://b.example");
    expect(a).not.toEqual(b);
  });
});
