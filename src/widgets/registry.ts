/**
 * The widget registry: every widget is a ui:// resource, self-contained by
 * construction — one chunk of HTML with styling and behavior inlined, no
 * external libraries, fonts, or links. The same HTML renders through all
 * three paths: result-level delivery via call, the show_widget shell, and
 * origin-hosted pages at signed URLs.
 *
 * The host bridge abstracts the render target: in-client, data arrives via
 * postMessage JSON-RPC after the iframe loads and events flow back the same
 * way; messages from any window but the parent are ignored. Origin-hosted,
 * data is embedded at serve time (window.__YAP_DATA__) and there is no event
 * channel — effects land directly in the system and the agent observes the
 * state change.
 */

export const UI_SCHEME_PREFIX = "ui://yap/";

/**
 * Browser permissions every widget asks its host for, declared as
 * `_meta.ui.permissions` (MCP Apps / SEP-1865). A host that honours a key adds
 * the matching Permissions Policy feature to the widget iframe's `allow`
 * attribute; one that doesn't simply ignores it. `clipboardRead` maps to
 * `clipboard-read`, which the dropzone's "Paste image" button needs for
 * `navigator.clipboard.read()` inside a cross-origin iframe. The spec draft
 * lists `clipboardWrite` but not yet `clipboardRead`; the key follows its
 * naming so a host that adds it finds it. Ctrl/Cmd-V needs no permission (a
 * paste event carries its own data), so it is the fallback the widget points to.
 */
export const WIDGET_PERMISSIONS = { clipboardRead: {} } as const;

export interface WidgetDef {
  name: string;
  uri: string;
  description: string;
  /** The description an instance with key login switched off advertises, where `description` mentions access keys. */
  descriptionWithoutKeys?: string;
  /** Body renderer + styles; the bridge is shared. */
  style: string;
  render: string;
  /** Origin pages are disabled for host-dependent widgets (the shell). */
  originHostable: boolean;
}

/** Dig the tool result's structuredContent out of a (possibly nested) params
 * envelope. Hosts re-deliver a result wrapped in { value: { … } } — sometimes
 * several levels deep (MCPJam does this seconds after the first render) — and
 * others nest the CallToolResult under { result: { … } }; reading only the top
 * level misses both and the widget blanks on re-mount. Exported as source so
 * the bridge and its unit test share one definition. */
export const TOOL_RESULT_UNWRAP_JS =
  `function __yapSc(params){var p=params,sc=p&&p.structuredContent,g=0;` +
  `while(!sc&&p&&g++<5){var n=(typeof p.value==="object"&&p.value!==null)?p.value:` +
  `(typeof p.result==="object"&&p.result!==null)?p.result:null;` +
  `if(!n)break;p=n;sc=p.structuredContent;}return sc;}`;

/** The upload-dropzone's finalize body, exported as source so the widget and
 * its integration test exercise one definition. The name given to
 * upload_request is the one that was asked for, so it wins: the browser's local
 * filename (often a camera name or a UUID) is sent only when the widget's data
 * carries no name. A name in the body replaces the reserved one at finalize. */
export const UPLOAD_FINALIZE_JS = `
  function finalizeBody(d, file) {
    var body = { mime_type: (file && file.type) || "application/octet-stream" };
    if (!String((d && d.name) || "").trim()) body.name = file.name;
    return body;
  }
`;

/** Human-readable byte sizes ("512 B", "2.0 KB", "10.9 MB", "312 MB"), shared
 * by every widget that prints a file size. Units are 1024-based; one decimal
 * below 100 of a unit, none from 100 up. Returns "" when the size is missing.
 * Display only: the server always sends and stores sizes as plain numbers. */
export const FORMAT_BYTES_JS = `
  function formatBytes(size) {
    if (size === null || size === undefined || size === "" || isNaN(Number(size))) return "";
    var units = ["B", "KB", "MB", "GB"];
    var n = Number(size), i = 0;
    while (n >= 1024 && i < units.length - 1) { n = n / 1024; i++; }
    if (i === 0) return String(n) + " " + units[0];
    var text = n < 100 ? n.toFixed(1) : String(Math.round(n));
    // Rounding can reach the next unit's threshold (1023.96 KB -> "1024.0").
    if (parseFloat(text) >= 1024 && i < units.length - 1) { text = "1.0"; i++; }
    return text + " " + units[i];
  }
`;

/** What the upload-dropzone does with a clipboard, exported as source so the
 * widget and its unit test exercise one definition. Both paste routes (the
 * Paste image button, which reads `navigator.clipboard.read()`, and the paste
 * event) resolve to `{ file, types }`: the first `image/*` item as a File, or
 * null, plus every MIME type the clipboard offered. `pasteOutcome` turns that
 * into one of three results: upload, "nothing on the clipboard", or "items,
 * but none an image" — the last carries a diagnostic line listing the types,
 * because what a device puts on the clipboard (a photo copied on iOS, say) can
 * only be read off the device. */
export const CLIPBOARD_IMAGE_JS = `
  function imageExtension(type) {
    var t = String(type || "").toLowerCase();
    if (t === "image/png") return "png";
    if (t === "image/jpeg") return "jpg";
    if (t === "image/gif") return "gif";
    if (t === "image/webp") return "webp";
    if (t === "image/svg+xml") return "svg";
    if (t === "image/heic") return "heic";
    if (t === "image/heif") return "heif";
    return "png";
  }
  function addType(types, type) {
    var t = String(type || "");
    if (t && types.indexOf(t) === -1) types.push(t);
  }
  function firstAsyncClipboardImage(items) {
    var types = [];
    var found = null;
    for (var i = 0; i < (items || []).length; i++) {
      var itemTypes = items[i].types || [];
      for (var j = 0; j < itemTypes.length; j++) {
        var type = String(itemTypes[j]);
        addType(types, type);
        if (!found && type.indexOf("image/") === 0) found = { item: items[i], type: type };
      }
    }
    if (!found) return Promise.resolve({ file: null, types: types });
    return found.item.getType(found.type).then(function (blob) {
      var mime = blob.type || found.type;
      return { file: new File([blob], "pasted-image." + imageExtension(mime), { type: mime }), types: types };
    });
  }
  function firstClipboardImage(e) {
    var data = e.clipboardData;
    var types = [];
    if (!data) return { file: null, types: types };
    var found = null;
    var items = data.items || [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item) continue;
      addType(types, item.type);
      if (!found && item.kind === "file" && String(item.type || "").indexOf("image/") === 0) {
        found = item.getAsFile();
      }
    }
    var files = data.files || [];
    for (var j = 0; j < files.length; j++) {
      var file = files[j];
      if (!file) continue;
      addType(types, file.type);
      if (!found && String(file.type || "").indexOf("image/") === 0) found = file;
    }
    return { file: found, types: types };
  }
  function pasteOutcome(result, again) {
    if (result.file) return { file: result.file, message: "", types: "" };
    if (!result.types.length) {
      return { file: null, message: "No image in the clipboard \\u2014 copy an image and " + again + " again.", types: "" };
    }
    return {
      file: null,
      message: "This can't be pasted as an image here. Photos from the Photos app often can't; use Choose file instead.",
      types: "Clipboard had: " + result.types.slice(0, 5).join(", "),
    };
  }
`;

/** The upload-dropzone's failure classifier, exported as source so the widget
 * and its unit test exercise one definition. It keys purely on the HTTP status
 * and our structured error `code` ({ error: { code, details } }) — never on the
 * human message text — so rewording a server message can't silently break the
 * friendly copy. The shared contract is the status code: the REST layer is
 * tested to return 413 for oversized files and 415 for disallowed types. */
export const UPLOAD_ERROR_JS = `
  function fileTypeLabel(file) {
    if (file && file.type) return file.type;
    var m = /\\.([^.]+)$/.exec((file && file.name) || "");
    return m ? "." + m[1] : "this file type";
  }
  function allowedLabel(details) {
    var allowed = details && details.allowed;
    return Array.isArray(allowed) && allowed.length ? " Accepted types: " + allowed.join(", ") + "." : "";
  }
  function parseUploadError(contentType, bodyText) {
    var body = String(bodyText || "");
    if ((contentType || "").indexOf("json") !== -1 || /^[\\s\\r\\n]*[\\{\\[]/.test(body)) {
      try {
        var parsed = JSON.parse(body);
        var err = parsed && parsed.error ? parsed.error : parsed;
        return { code: String((err && err.code) || ""), details: (err && err.details) || null };
      } catch (_e) {}
    }
    return { code: "", details: null };
  }
  function explainUploadFailure(stage, statusCode, contentType, bodyText, file) {
    var parsed = parseUploadError(contentType, bodyText);
    var code = parsed.code;
    var atFinalize = stage === "finalize";
    // Expired or otherwise rejected link (our server: 401; an S3 presign: 403).
    if (statusCode === 401 || statusCode === 403 || code === "unauthorized" || code === "forbidden") {
      return { message: "This upload link has expired or is no longer valid. Request a fresh upload link and try again.", retry: false };
    }
    // Single-use link already consumed, or the upload already finalized.
    if (statusCode === 409 || code === "conflict") {
      return { message: "This upload link has already been used. Request a fresh upload link and try again.", retry: false };
    }
    // File larger than the server's configured limit (HTTP 413). An upload-stage
    // rejection never consumes the link, so the same link can take a smaller file.
    if (statusCode === 413 || code === "payload_too_large") {
      var size = file && file.size ? " Selected file size: " + formatBytes(file.size) + "." : "";
      var next = atFinalize ? " Request a fresh upload link to choose another file." : "";
      return { message: "The selected file is too large." + size + next, retry: !atFinalize };
    }
    // MIME type outside the configured allowlist (HTTP 415).
    if (statusCode === 415 || code === "unsupported_media_type") {
      var typeNext = atFinalize ? " Request a fresh upload link to choose another file." : "";
      if (file && String(file.type || "").indexOf("image/") === 0) {
        return { message: "This image type isn't accepted here (" + file.type + "). Use Choose file with a JPEG or PNG." + typeNext, retry: !atFinalize };
      }
      return { message: "The selected file type is not accepted (" + fileTypeLabel(file) + ")." + allowedLabel(parsed.details) + typeNext, retry: !atFinalize };
    }
    if (atFinalize) {
      return { message: "Finalizing failed. The bytes uploaded, but the file could not be finalized; request a fresh upload link and try again.", retry: false };
    }
    return { message: "Upload failed. Request a fresh upload link and try again.", retry: true };
  }
`;

/**
 * Calls to the instance for the widgets that carry a person's input or show
 * what they approve (secret-input, service-approve). Every call goes to
 * `window.__YAP_BASE__`, the instance the widget's HTML was served by, never
 * to a URL from the widget's data. `loadView` takes the view from an origin
 * page's own embedded data (built by the server at serve time) and otherwise
 * fetches it, since data handed over in a host's frame came through the model.
 * Inlined into each such widget's render, so it also works mounted in the shell.
 */
export const SERVER_CALL_JS = `
  function serverCall(path, body, done, failed) {
    var yapBase = window.__YAP_BASE__;
    if (!yapBase) { failed("This page cannot tell which Yap it belongs to. Ask for a new link."); return; }
    fetch(yapBase + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(function (res) {
        return res.text().then(function (text) {
          var parsed = null;
          try { parsed = JSON.parse(text); } catch (_e) {}
          if (res.ok) { done(parsed); return; }
          failed(parsed && parsed.error && parsed.error.message ? String(parsed.error.message) : "");
        });
      })
      .catch(function () { failed("Could not reach the server. Check the connection and try again."); });
  }
  function loadView(d, path, done, failed) {
    if (document.documentElement.getAttribute("data-yap-mode") === "origin" && window.__YAP_DATA__ === d) { done(d); return; }
    serverCall(path, { token: d.token }, done, function (message) { failed(message || "This page could not be loaded. Ask for a new one."); });
  }
  // Who decides, as this page knows it. After a provider login the server
  // renders the page itself with d.login, its own data and never a host's, and
  // the decision carries that login's one-off ticket. Otherwise the page
  // offers the instance's login providers first, as links that start a login
  // for this very page (in a host's frame they open a tab of their own, where
  // the login and the decision happen), and an access key second, unless the
  // instance switched key login off: then the page has no key field at all and
  // the decision waits for the provider login.
  function keyLoginOn(logins) { return !(logins && logins.keyLogin === false); }
  function providerLogin(d) {
    var origin = document.documentElement.getAttribute("data-yap-mode") === "origin" && window.__YAP_DATA__ === d;
    return origin && d.login && d.login.ticket ? d.login : null;
  }
  function loggedInHtml(login) {
    return '<p>Logged in as <strong>' + esc(login.user && login.user.name) + '</strong> with ' + esc(login.provider && login.provider.label) + '.</p>';
  }
  function providerLinksHtml(d, logins, purpose) {
    var providers = logins && Array.isArray(logins.providers) ? logins.providers : [];
    if (!providers.length || !window.__YAP_BASE__) return "";
    var inFrame = document.documentElement.getAttribute("data-yap-mode") !== "origin";
    var out = '<div class="logins">';
    for (var i = 0; i < providers.length; i++) {
      var p = providers[i] || {};
      var href = window.__YAP_BASE__ + "/oidc/" + encodeURIComponent(String(p.id)) + "/start?for=" + purpose +
        "&request=" + encodeURIComponent(d.request_id) + "&token=" + encodeURIComponent(d.token);
      out += '<a href="' + esc(href) + '"' + (inFrame ? ' target="_blank" rel="noopener"' : '') + '>Continue with ' + esc(p.label) + '</a>';
    }
    out += '</div>';
    if (inFrame) out += '<p class="muted">The login opens in a tab of its own; you decide there.</p>';
    return keyLoginOn(logins) ? out + '<p class="muted">Or use an access key:</p>' : out;
  }
  function destinationsHtml(dests) {
    var out = "";
    for (var i = 0; i < dests.length; i++) {
      var x = dests[i] || {};
      var per = Array.isArray(x.chosenPerRun) ? x.chosenPerRun : [];
      out += '<p><strong>' + esc(x.label) + '</strong><br>' +
        (x.value === null || x.value === undefined
          ? '<span class="muted">Chosen by whoever runs the service.</span>'
          : '<span class="value">' + esc(x.value) + '</span>' +
            (per.length ? '<br><span class="muted">Filled in by whoever runs it: ' + esc(per.join(", ")) + '</span>' : '')) +
        '</p>';
    }
    return out;
  }
`;

/** Shared bridge, inlined into every widget. */
const BRIDGE_JS = `
  var MODE = document.documentElement.getAttribute("data-yap-mode") || "client";
  var pending = {};
  var reqId = 1;
  ${TOOL_RESULT_UNWRAP_JS}
  function send(msg) { try { parent.postMessage(msg, "*"); } catch (e) {} }
  // The body's own height: <html> also holds the padding below, and its
  // scrollHeight is never less than the frame the host has already given.
  function announceHeight() {
    send({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: {
      width: document.documentElement.scrollWidth, height: Math.ceil(document.body.getBoundingClientRect().height)
    } });
  }
  // Outside inline, a host may draw its own controls over the widget. It gives
  // the space they cover as safeAreaInsets, and <html> is padded by it: the
  // content starts and ends clear of the controls and scrolls behind them.
  var SIDES = ["top", "right", "bottom", "left"];
  var hostMode;                  // the display mode last acted on
  var hostPadding = [0, 0, 0, 0];
  var hostQueued = false;
  function merge(into, from) {
    for (var k in from) if (from[k] !== undefined) into[k] = from[k];
    return into;
  }
  // What a host says of itself comes in parts; a part left out keeps its value.
  function mergeHostContext(part) {
    if (!part || typeof part !== "object") return;
    var context = window.__yapHostContext || (window.__yapHostContext = {});
    var insets = merge(context.safeAreaInsets || {}, part.safeAreaInsets);
    merge(context, part).safeAreaInsets = insets;
    // Parts come in quick succession while the host's controls move: all that
    // arrive within one animation frame are applied once.
    if (!hostQueued) { hostQueued = true; requestAnimationFrame(applyHostContext); }
  }
  function applyHostContext() {
    hostQueued = false;
    var context = window.__yapHostContext, insets = context.safeAreaInsets;
    var padded = context.displayMode !== "inline";
    var next = SIDES.map(function (side) {
      return padded && Number.isFinite(insets[side]) && insets[side] > 0 ? insets[side] : 0;
    });
    // Only these wrap the text anew. The top and bottom insets leave the
    // content's height alone, so they are never a reason to report it.
    var rewrapped = context.displayMode !== hostMode || next[1] !== hostPadding[1] || next[3] !== hostPadding[3];
    if (next.join() !== hostPadding.join()) document.documentElement.style.padding = next.join("px ") + "px";
    hostMode = context.displayMode;
    hostPadding = next;
    if (rewrapped) announceHeight();
  }
  function emit(event, params) {
    if (MODE === "client") send({ jsonrpc: "2.0", method: "ui/event", params: Object.assign({ event: event }, params || {}) });
  }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = reqId++;
      pending[id] = { resolve: resolve, reject: reject };
      send({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }
  window.addEventListener("message", function (e) {
    // Only the host speaks to the bridge. Any other window (a frame inside the
    // widget, say) could forge a reply, since request ids are sequential, or a
    // tool result. A standalone page is its own parent.
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && pending[m.id]) {
      var p = pending[m.id];
      delete pending[m.id];
      if (m.error) p.reject(m.error); else p.resolve(m.result);
      return;
    }
    // For a widget that needs more of what the host says than its data.
    if (m.method && window.__yapOnHost) window.__yapOnHost(m.method, m.params);
    if (m.method === "ui/notifications/host-context-changed") { mergeHostContext(m.params); return; }
    // Internal channel: the shell pushes a nested widget's data this way.
    if (m.method === "ui/render-data" || m.method === "ui/notifications/render-data") {
      var d = (m.params && m.params.data) || m.params || {};
      window.__yapOnData && window.__yapOnData(d);
      return;
    }
    // MCP Apps channel: the host delivers the tool result; our data rides in
    // structuredContent (see show_widget). Some hosts wrap a re-delivered result
    // in one or more { value: … } envelopes — dig through them. A re-deliver with
    // no structuredContent is ignored so an empty update can't clobber a rendered
    // view (the shell's own render guard also protects against that).
    if (m.method === "ui/notifications/tool-result") {
      var sc = __yapSc(m.params);
      if (sc && typeof sc === "object" && Object.keys(sc).length > 0) {
        window.__yapOnData && window.__yapOnData(sc);
      }
      return;
    }
    // tool-input carries the call's arguments. When a host re-mounts the iframe
    // it replays these even if it drops our structuredContent — so they're the
    // recovery path: {widget, params} with no html, which the shell resolves
    // via resources/read.
    if (m.method === "ui/notifications/tool-input") {
      var args = m.params && m.params.arguments;
      // Some hosts replay the arguments (or just the params member) as a JSON
      // string; an unparsed string would mount the widget with no data.
      if (typeof args === "string") { try { args = JSON.parse(args); } catch (_e) {} }
      if (args && typeof args === "object" && args.widget) {
        // The replayed arg is whatever the caller passed (possibly a bare name);
        // normalize to the registered ui:// uri so resources/read can resolve it.
        var w = String(args.widget);
        if (w.indexOf("://") === -1) w = "${UI_SCHEME_PREFIX}" + w;
        var wp = args.params;
        if (typeof wp === "string") { try { wp = JSON.parse(wp); } catch (_e) { wp = undefined; } }
        window.__yapOnData && window.__yapOnData({ widget: w, params: wp });
      }
      return;
    }
  });
  function onData(cb) {
    window.__yapOnData = function (d) { cb(d); requestAnimationFrame(announceHeight); };
    // Origin-hosted: data is baked into the page; no host channel at all.
    if (window.__YAP_DATA__) { window.__yapOnData(window.__YAP_DATA__); return; }
    // MCP Apps handshake (ui/initialize -> initialized). A non-MCP-Apps parent
    // (e.g. the shell, when this widget is nested) simply won't answer; we also
    // emit ui/ready so the shell can push data over the internal channel.
    // appInfo + protocolVersion are required by spec-strict hosts: MCPJam logs
    // -32603 (and masks it with its own shim) and Claude leaves the widget blank
    // when they're absent. Bare appCapabilities is not enough.
    request("ui/initialize", {
      appInfo: { name: "yap", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: "2026-01-26",
    })
      .then(function (r) {
        mergeHostContext(r && r.hostContext);
        // The mode it starts in is not a change of mode.
        hostMode = window.__yapHostContext && window.__yapHostContext.displayMode;
        send({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      })
      .catch(function () {});
    send({ jsonrpc: "2.0", method: "ui/ready" });
  }
  // HTML-escape for text and double-quoted-attribute contexts. Widget data
  // (file names, mime types) is user-controlled and must never be trusted in
  // an innerHTML sink.
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  // Allow only http(s) URLs into href/src; reject javascript:, data:, etc.
  function safeUrl(v) {
    var s = String(v == null ? "" : v);
    return /^https?:\\/\\//i.test(s) ? esc(s) : "#";
  }
  // Mirror the bridge onto window so a widget the shell mounts in-place (its
  // render injected as a top-level <script>, not wrapped in this IIFE) can still
  // resolve onData/esc/safeUrl/emit/announceHeight by their bare names.
  window.onData = onData; window.esc = esc; window.safeUrl = safeUrl;
  window.emit = emit; window.announceHeight = announceHeight;
  window.request = request; window.send = send;
`;

const BASE_STYLE = `
  :root {
    color-scheme: light dark;
    /* Inherit the host's surface and theme tokens where provided; every token
       carries a light-dark() fallback so the widget themes correctly on hosts
       that pass nothing. Background defaults to transparent so we sit on the
       host's own surface instead of painting an opaque slab. */
    --yap-font: var(--font-sans, system-ui, -apple-system, sans-serif);
    --yap-fg: var(--color-text-primary, light-dark(#16161d, #ededf2));
    --yap-fg-muted: var(--color-text-secondary, light-dark(#5b5b66, #9a9aa6));
    --yap-bg: var(--color-background-primary, transparent);
    --yap-surface: var(--color-background-secondary, light-dark(rgba(22,22,29,.05), rgba(255,255,255,.07)));
    --yap-border: var(--color-border-primary, light-dark(rgba(22,22,29,.18), rgba(255,255,255,.2)));
    --yap-danger: var(--color-text-danger, light-dark(#c0392b, #ff6b5e));
  }
  * { box-sizing: border-box; }
  /* The widget renders inside the host's own container; we draw no card chrome
     of our own — the host owns the surface and border. The body is that
     container, and its padding is the single source of content inset. */
  body { margin: 0; font: 14px/1.45 var(--yap-font); color: var(--yap-fg); background: var(--yap-bg); padding: 18px; }
  .card { max-width: 560px; }
  .muted { color: var(--yap-fg-muted); font-size: 12px; }
  .err { color: var(--yap-danger); }
  button { font: inherit; color: inherit; padding: 6px 14px; border-radius: var(--border-radius-small, 8px);
           border: 1px solid var(--yap-border); background: var(--yap-surface); cursor: pointer; }
  .logins { display: flex; flex-direction: column; gap: 8px; margin: 0 0 10px; }
  .logins a { display: block; text-align: center; padding: 7px 14px; border-radius: var(--border-radius-small, 8px);
              border: 1px solid var(--yap-border); background: var(--yap-surface); color: inherit; text-decoration: none; font-weight: 600; }
`;

export const WIDGETS: Record<string, WidgetDef> = {
  shell: {
    name: "shell",
    uri: `${UI_SCHEME_PREFIX}shell`,
    description:
      "Generic widget shell: renders any registered ui:// widget in its own document with the supplied params. The statically-declared template for show_widget.",
    originHostable: false,
    // No chrome of its own: the mounted widget sits directly in the shell body
    // and inherits BASE_STYLE's inset.
    style: "",
    render: `
      var root = document.getElementById("root");
      var rendered = false;       // a widget render is mounted in this document
      var renderedUsable = false; // ...and it received usable (non-empty) params
      var widgetCb = null;        // the mounted widget's onData callback
      function usable(p) { if (!p || typeof p !== "object") return false; for (var k in p) return true; return false; }
      function fail(msg) { if (!rendered) root.innerHTML = '<div class="card err">shell: ' + msg + '</div>'; }
      // Mount the widget's {style, render} in THIS document — no nested iframe,
      // which a strict host (Claude Desktop, Mistral Vibe) won't let a widget
      // frame spawn (frame-src), leaving the old nesting shell blank. The mount
      // is quality-gated, not one-shot: the host's channels race (a replayed
      // tool-input can beat the tool-result carrying the real params), so a
      // mount made from empty params must accept the real data when it arrives.
      // The reverse never happens — once a widget holds usable params it is not
      // re-rendered (it may carry user state, e.g. an upload in progress).
      function mount(src, params) {
        if (rendered) {
          if (renderedUsable || !usable(params)) return;
          renderedUsable = true;
          if (widgetCb) widgetCb(params);
          return;
        }
        rendered = true;
        renderedUsable = usable(params);
        if (src.style) { var st = document.createElement("style"); st.textContent = src.style; document.head.appendChild(st); }
        // Re-point the data channel: the widget's onData(cb) must receive its
        // own params, not the shell envelope. Keeping the callback lets a later
        // delivery upgrade an empty mount in place.
        window.onData = function (cb) {
          widgetCb = function (p) { cb(p || {}); requestAnimationFrame(announceHeight); };
          widgetCb(params);
        };
        // Inline script — runs under the same CSP the shell document already
        // satisfies (no nested frame, no eval).
        var s = document.createElement("script");
        s.textContent = src.render;
        document.body.appendChild(s);
      }
      onData(function (d) {
        if (!d || !d.widget) { fail("no widget named"); return; }
        // Primary path: show_widget inlines the chosen widget's style + render
        // in structuredContent.
        if (d.render) { mount(d, d.params); return; }
        // Recovery path: a host re-mounted us and replayed only the tool-input
        // {widget, params} with no inline render. Read the widget's document
        // through the host and pull its embedded {style, render} (data-yap-src).
        if (rendered && (renderedUsable || !usable(d.params))) return;
        var uri = d.widget.indexOf("://") === -1 ? "${UI_SCHEME_PREFIX}" + d.widget : d.widget;
        request("resources/read", { uri: uri })
          .then(function (r) {
            var html = r && r.contents && r.contents[0] && r.contents[0].text;
            var doc = html && new DOMParser().parseFromString(html, "text/html");
            var el = doc && doc.querySelector("[data-yap-src]");
            var src = el ? JSON.parse(el.textContent) : null;
            if (!src || !src.render) { fail("empty widget"); return; }
            mount(src, d.params);
          })
          .catch(function (err) { fail("could not load widget (" + (err && err.message || err) + ")"); });
      });
    `,
  },

  "upload-dropzone": {
    name: "upload-dropzone",
    uri: `${UI_SCHEME_PREFIX}upload-dropzone`,
    description:
      "File-upload dropzone: lets a human pick or drop a file, streams it to the signed upload link, and finalizes the upload. Data: { file_id, upload_url, complete_url, name? }; with name set, the file keeps that name instead of the browser's filename.",
    originHostable: true,
    style: `
      .drop { border: 2px dashed rgba(128,128,128,.5); border-radius: 10px; padding: 28px; text-align: center; max-width: 560px; }
      .drop.over { border-color: #4a90d9; background: rgba(74,144,217,.08); }
      .drop:focus-visible { outline: none; border-color: #4a90d9; background: rgba(74,144,217,.08); }
      .progress { display: none; margin: 14px auto 0; max-width: 360px; text-align: left; }
      .progress.visible { display: block; }
      .track { overflow: hidden; height: 8px; border-radius: 999px; background: var(--yap-surface); border: 1px solid var(--yap-border); }
      .bar { width: 0%; height: 100%; background: #4a90d9; transition: width .18s ease; }
      .progress.indeterminate .bar { width: 28%; animation: yap-upload-pulse 1.1s ease-in-out infinite alternate; }
      .phase { display: block; margin-top: 6px; font-size: 12px; color: var(--yap-fg-muted); }
      .done { color: #2e7d32; }
      .err { color: var(--yap-danger); }
      button:disabled { opacity: .6; cursor: default; }
      @keyframes yap-upload-pulse { from { transform: translateX(0); } to { transform: translateX(260%); } }
    `,
    render: `
      onData(function (d) {
        var root = document.getElementById("root");
        root.innerHTML = '<div class="drop" id="zone" tabindex="0" aria-label="Upload file dropzone"><p><strong>Drop a file or paste an image</strong> or</p>' +
          '<p class="muted" id="hint"></p>' +
          '<p><button id="pick">Choose file</button> <button id="paste">Paste image</button></p>' +
          '<input id="file" type="file" style="display:none">' +
          '<p class="muted" id="status">Waiting for a file\\u2026</p>' +
          '<p class="muted" id="cliptypes" style="font-size:12px"></p>' +
          '<div class="progress" id="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
          '<div class="track"><div class="bar" id="bar"></div></div><span class="phase" id="phase"></span></div></div>';
        var zone = document.getElementById("zone");
        var input = document.getElementById("file");
        var status = document.getElementById("status");
        var pick = document.getElementById("pick");
        var pasteBtn = document.getElementById("paste");
        var progress = document.getElementById("progress");
        var bar = document.getElementById("bar");
        var phase = document.getElementById("phase");
        // Only the platform's own shortcut is shown; Apple keyboards paste with Cmd.
        var platform = String((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || "");
        var pasteKey = /Mac|iPhone|iPad|iPod/.test(platform) ? "\\u2318V" : "Ctrl+V";
        document.getElementById("hint").textContent = "Click here, then press " + pasteKey;
        // The paste *event* needs a keyboard or context-menu gesture, which a
        // non-editable page never gets on iOS — the button covers those hosts
        // through the async clipboard API, which a plain tap may invoke (the
        // OS shows its own paste-permission bubble). Removed where
        // clipboard.read is missing; ctrl-V still works via the paste handler.
        if (!(navigator.clipboard && navigator.clipboard.read)) {
          pasteBtn.parentNode.removeChild(pasteBtn);
          pasteBtn = null;
        }
        var busy = false;
        var locked = false;
        function setStatus(text, cls) { status.textContent = text; status.className = "muted " + (cls || ""); requestAnimationFrame(announceHeight); }
        function setClipboardTypes(text) { document.getElementById("cliptypes").textContent = text || ""; }
        function setControls(enabled) { pick.disabled = !enabled; if (pasteBtn) pasteBtn.disabled = !enabled; }
        function setProgress(percent, text, indeterminate) {
          var pct = Math.max(0, Math.min(100, Number(percent) || 0));
          progress.className = "progress visible" + (indeterminate ? " indeterminate" : "");
          progress.setAttribute("aria-valuenow", String(Math.round(pct)));
          bar.style.width = pct + "%";
          phase.textContent = text || "";
          requestAnimationFrame(announceHeight);
        }
        function resetProgress() {
          progress.className = "progress";
          progress.setAttribute("aria-valuenow", "0");
          bar.style.width = "0%";
          phase.textContent = "";
        }
        ${FORMAT_BYTES_JS}
        ${UPLOAD_ERROR_JS}
        ${UPLOAD_FINALIZE_JS}
        ${CLIPBOARD_IMAGE_JS}
        function safeUploadName(file) {
          var name = String((file && file.name) || "").trim();
          if (name && name.length <= 255 && !/[\\/\\\\\\x00-\\x1f\\x7f]/.test(name)) return name;
          return "pasted-image." + imageExtension(file && file.type);
        }
        function withSafeName(file) {
          var safeName = safeUploadName(file);
          if (safeName === file.name) return file;
          return new File([file], safeName, { type: file.type || "image/png", lastModified: file.lastModified || Date.now() });
        }
        function readJsonOrText(response) {
          var contentType = response.headers.get("content-type") || "";
          return response.text().then(function (text) {
            var data = null;
            if (contentType.indexOf("json") !== -1 || /^[\\s\\r\\n]*[\\{\\[]/.test(text)) {
              try { data = JSON.parse(text); } catch (_e) {}
            }
            return { ok: response.ok, status: response.status, contentType: contentType, text: text, data: data };
          });
        }
        function putFile(file) {
          return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open("PUT", d.upload_url);
            xhr.upload.onprogress = function (evt) {
              if (evt.lengthComputable) {
                var pct = Math.max(0, Math.min(100, (evt.loaded / evt.total) * 100));
                setProgress(pct, "Uploading " + Math.round(pct) + "%", false);
              } else {
                setProgress(12, "Uploading\\u2026", true);
              }
            };
            xhr.onload = function () {
              if (xhr.status >= 200 && xhr.status < 300) { resolve(); return; }
              reject(explainUploadFailure("upload", xhr.status, xhr.getResponseHeader("content-type") || "", xhr.responseText || "", file));
            };
            xhr.onerror = function () { reject({ message: "Upload failed. Check the connection, request a fresh upload link, and try again.", retry: true }); };
            xhr.ontimeout = function () { reject({ message: "Upload timed out. Request a fresh upload link and try again.", retry: true }); };
            xhr.onabort = function () { reject({ message: "Upload canceled. Choose a file when you are ready to try again.", retry: true }); };
            setProgress(8, "Uploading\\u2026", true);
            xhr.send(file);
          });
        }
        function upload(file) {
          if (busy || locked) return;
          busy = true;
          setClipboardTypes("");
          var stage = "upload";
          setControls(false);
          setStatus("Uploading " + file.name + "\\u2026");
          setProgress(0, "Starting upload\\u2026", false);
          putFile(file)
            .then(function () {
              stage = "finalize";
              setStatus("Finalizing " + file.name + "\\u2026");
              setProgress(100, "Finalizing\\u2026", false);
              return fetch(d.complete_url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(finalizeBody(d, file)),
              });
            })
            .then(function (r) {
              return readJsonOrText(r).then(function (res) {
                if (!res.ok) throw explainUploadFailure("finalize", res.status, res.contentType, res.text, file);
                return res.data || JSON.parse(res.text || "{}");
              });
            })
            .then(function (f) {
              locked = true;
              setStatus("Uploaded " + f.name + " (" + formatBytes(f.size) + ")", "done");
              setProgress(100, "Complete", false);
              emit("upload-complete", { file_id: d.file_id, name: f.name, size: f.size });
            })
            .catch(function (err) {
              if (!err || err.retry === undefined) err = explainUploadFailure(stage, 0, "", String(err && err.message || err || ""), file);
              var message = String(err && err.message || err || "Upload failed. Request a fresh upload link and try again.");
              setStatus(message, "err");
              setProgress(100, "Failed", false);
              locked = !!(err && err.retry === false);
              setControls(err && err.retry === false ? false : true);
            })
            .then(function () {
              busy = false;
              if (!locked && !pick.disabled) setControls(true);
            });
        }
        // Both a permissions-policy block (the iframe lacks allow="clipboard-read")
        // and a declined browser prompt reject with NotAllowedError. The policy is
        // queryable where the browser exposes it, and Chromium names it in the
        // message; anything else is treated as the user saying no. Errors that are
        // not NotAllowedError mean the API is unusable here, same advice as a block.
        function clipboardBlocked(err) {
          var policy = document.permissionsPolicy || document.featurePolicy;
          try {
            if (policy && policy.allowsFeature && !policy.allowsFeature("clipboard-read")) return true;
          } catch (_e) {}
          return /permissions? policy/i.test(String(err && err.message || ""));
        }
        function clipboardRefusal(err) {
          if (err && err.name === "NotAllowedError" && !clipboardBlocked(err)) {
            return "Paste was not allowed. Try again and allow it, or choose a file.";
          }
          return "This app can't read the clipboard here. Press " + pasteKey + " instead, or choose a file.";
        }
        resetProgress();
        pick.addEventListener("click", function () { if (!busy && !locked) input.click(); });
        if (pasteBtn) pasteBtn.addEventListener("click", function () {
          if (busy || locked) return;
          navigator.clipboard.read()
            .then(firstAsyncClipboardImage)
            .then(function (result) {
              if (busy || locked) return;
              var out = pasteOutcome(result, "try");
              if (!out.file) { setStatus(out.message); setClipboardTypes(out.types); return; }
              upload(out.file);
            })
            .catch(function (err) {
              setStatus(clipboardRefusal(err), "err");
            });
        });
        input.addEventListener("click", function () { input.value = ""; });
        input.addEventListener("change", function () { if (input.files[0]) upload(input.files[0]); });
        ["dragover", "dragenter"].forEach(function (ev) {
          zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add("over"); });
        });
        ["dragleave", "drop"].forEach(function (ev) {
          zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove("over"); });
        });
        zone.addEventListener("drop", function (e) {
          if (!busy && !locked && e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]);
        });
        // Paste is document-wide: the widget owns its whole document, so any
        // click inside it is enough to make ctrl-V land here — requiring the
        // zone itself to hold focus makes the advertised paste a silent no-op.
        // A re-delivered render must not stack handlers (one paste, two
        // uploads), so the previous handler is removed first.
        if (window.__yapPasteHandler) document.removeEventListener("paste", window.__yapPasteHandler);
        window.__yapPasteHandler = function (e) {
          if (busy || locked) return;
          var out = pasteOutcome(firstClipboardImage(e), "paste");
          if (!out.file) {
            if (e.clipboardData) { setStatus(out.message); setClipboardTypes(out.types); }
            return;
          }
          e.preventDefault();
          upload(withSafeName(out.file));
        };
        document.addEventListener("paste", window.__yapPasteHandler);
        // A paste only reaches this document once it has focus, and inside a host
        // iframe it has none until clicked. Focusing the zone makes Ctrl/Cmd-V work
        // straight away, but never at the host's expense: focus is taken at render
        // only when this document already has it (an origin page, or a click that
        // landed here first), otherwise on the pointer's first entry. Like the
        // paste handler, a re-delivered render replaces the previous listener.
        function focusZone() {
          if (document.activeElement && document.activeElement !== document.body && document.activeElement !== zone) return;
          try { zone.focus({ preventScroll: true }); } catch (_e) {}
        }
        if (window.__yapFocusHandler) document.documentElement.removeEventListener("pointerenter", window.__yapFocusHandler);
        window.__yapFocusHandler = function () { window.__yapFocusHandler = null; focusZone(); };
        if (document.hasFocus()) focusZone();
        else document.documentElement.addEventListener("pointerenter", window.__yapFocusHandler, { once: true });
      });
    `,
  },

  "media-card": {
    name: "media-card",
    uri: `${UI_SCHEME_PREFIX}media-card`,
    description:
      "Media card for show_file: images, audio, and video play inline; anything else gets a clean file card. Every kind offers one plain-text download link. Data: show_file's result, flat ({ kind, url, download_url?, name?, mime_type?, size? }); a {widget, data} or {data} wrapper is unwrapped.",
    originHostable: true,
    style: `
      img { max-width: 100%; border-radius: 8px; display: block; }
      audio { width: 100%; display: block; }
      .medianame { margin: 0 0 8px; overflow-wrap: anywhere; }
      /* Fit the real video's content height once metadata loads (natural ratio);
         fall back to 16:9 only for the pre-load placeholder, so the box doesn't
         start as a squat default and jump. */
      video { width: 100%; aspect-ratio: auto 16 / 9; border-radius: 8px; display: block; }
      .filerow { display: flex; align-items: center; gap: 12px; }
      .fileicon { font-size: 28px; }
      .preview-expired, .preview-failed { border: 1px solid var(--yap-border); border-radius: 8px; padding: 16px; background: var(--yap-surface); color: var(--yap-fg-muted); font-size: 13px; }
      .dl-line { margin: 12px 0 0; }
      a.dl { color: inherit; font-size: 13px; text-decoration: underline; text-underline-offset: 2px; }
    `,
    render: `
      ${FORMAT_BYTES_JS}
      onData(function (d) {
        var root = document.getElementById("root");
        // The card's own fields. A payload without any of them may be a wrapper
        // around the real one: show_file's whole _meta envelope passed as params
        // ({ widget, data: {…} }) or a bare { data: {…} }. Use the inner object.
        // Only a wrapper with no card fields of its own is unwrapped, and only a
        // couple of levels deep.
        function hasCardFields(x) {
          return !!x && (x.kind != null || x.url != null || x.name != null || x.mime_type != null || x.download_url != null);
        }
        for (var depth = 0; depth < 3 && d && !hasCardFields(d) && typeof d.data === "object" && d.data !== null; depth++) {
          d = d.data;
        }
        // Host delivery can drop or thin the payload (a replayed tool-input
        // without params, a stringified envelope). An empty payload gets a
        // plain "no data" state — never the generic file row, which reads as a
        // real file named "file". A partial payload still renders as richly as
        // it can: the kind is derived from the mime type when absent.
        if (!hasCardFields(d)) {
          root.innerHTML = '<div class="card"><div class="preview-failed">No file data reached the card - re-run show_file to refresh</div></div>';
          return;
        }
        var mime = String(d.mime_type || "");
        var kind = String(d.kind || "");
        if (!kind) {
          if (mime.indexOf("image/") === 0) kind = "image";
          else if (mime.indexOf("audio/") === 0) kind = "audio";
          else if (mime.indexOf("video/") === 0) kind = "video";
          else kind = "file";
        }
        var displayName = String(d.name || "file");
        var name = esc(displayName);
        var url = safeUrl(d.url);
        var size = Number(d.size) || 0;
        var sizeNote = size ? '<span class="muted"> \\u00b7 ' + formatBytes(size) + "</span>" : "";
        var inner;
        document.title = displayName;
        if ((kind === "audio" || kind === "video") && window.navigator && navigator.mediaSession && window.MediaMetadata) {
          try {
            navigator.mediaSession.metadata = new MediaMetadata({ title: displayName });
          } catch (_e) {}
        }
        if (kind === "image") inner = '<img src="' + url + '" alt="' + name + '">';
        // A player has no picture of its own, so the audio card names its file
        // above the controls (images and videos identify themselves).
        else if (kind === "audio") inner = '<div class="medianame">' + name + sizeNote + '</div>' +
          '<audio controls src="' + url + '"></audio>';
        else if (kind === "video") inner = '<video controls src="' + url + '"></video>';
        else inner = '<div class="filerow"><span class="fileicon">\\ud83d\\udcc4</span><div><div>' + name + sizeNote +
          '</div><div class="muted">' + esc(mime) + '</div></div></div>';
        // A download link for every file type, sitting where the expiry note
        // used to. Uses the server's dedicated attachment link (download_url) so
        // it saves the file rather than rendering inline; a direct, non-stored
        // URL has no download_url, so fall back to the inline url. Omitted when
        // neither is a usable http(s) link (safeUrl collapses those to "#").
        var dlRaw = String(d.download_url != null ? d.download_url : (d.url != null ? d.url : ""));
        var dlUrl = safeUrl(d.download_url != null ? d.download_url : d.url);
        var dl = dlUrl !== "#" ? '<p class="dl-line"><a class="dl" href="' + dlUrl + '" download target="_blank" rel="noopener noreferrer">Download</a></p>' : "";
        root.innerHTML = '<div class="card"><div id="preview">' + inner + "</div>" + dl + "</div>";
        // Strict MCP Apps sandboxes (e.g. Claude) drop a target=_blank anchor, so
        // ask the host to open the link via ui/open-link. The anchor still works
        // on permissive hosts and is the fallback if the host has no ui/open-link;
        // origin-hosted pages (window.__YAP_DATA__) have no host and navigate natively.
        var dlEl = root.querySelector("a.dl");
        if (dlEl && dlUrl !== "#" && !window.__YAP_DATA__) {
          dlEl.addEventListener("click", function (e) {
            e.preventDefault();
            request("ui/open-link", { url: dlRaw }).catch(function () {
              try { window.open(dlRaw, "_blank", "noopener,noreferrer"); } catch (_e) {}
            });
          });
        }
        var media = root.querySelector("img,video,audio");
        if (media) {
          media.addEventListener(media.tagName === "IMG" ? "load" : "loadedmetadata", announceHeight);
          media.addEventListener("error", function () {
            var preview = document.getElementById("preview");
            if (!preview) return;
            var expiring = d.expires_in !== undefined && d.expires_in !== null;
            preview.className = expiring ? "preview-expired" : "preview-failed";
            preview.textContent = expiring ? "File preview expired - re-run to refresh" : "Preview failed to load";
            requestAnimationFrame(announceHeight);
          });
        }
      });
    `,
  },

  "secret-input": {
    name: "secret-input",
    uri: `${UI_SCHEME_PREFIX}secret-input`,
    description:
      "One-off form for a service's secrets: where they will be sent, then a password field per requested secret path, with the driver's label and description, and the person's login, which saving needs: one of the instance's login providers (in a host's frame it opens a tab of its own) or their access key. In a host's frame it fetches the form from the instance it was served by before showing anything, and it POSTs the values only there, with its own signed token, so they never pass through the host or the model; then it shows \"Saved\" and nothing else. Data: secret_request's _meta.data ({ request_id, token, … }).",
    descriptionWithoutKeys:
      "One-off form for a service's secrets: where they will be sent, then a password field per requested secret path, with the driver's label and description, and the person's login through one of the instance's login providers, which saving needs (in a host's frame it opens a tab of its own, where the person fills in and saves the form). It fetches the form from the instance it was served by before showing anything, and it POSTs the values only there, with its own signed token, so they never pass through the host or the model; then it shows \"Saved\" and nothing else. Data: secret_request's _meta.data ({ request_id, token, … }).",
    originHostable: true,
    style: `
      form { display: block; }
      .field { display: block; margin: 0 0 14px; }
      .field .label { display: block; font-weight: 600; }
      .field .muted { display: block; }
      .field input { display: block; width: 100%; margin-top: 6px; font: inherit; color: inherit; padding: 7px 10px;
                     border-radius: var(--border-radius-small, 8px); border: 1px solid var(--yap-border); background: var(--yap-bg); }
      .dest { border: 1px solid var(--yap-border); border-radius: var(--border-radius-small, 8px); padding: 8px 10px; margin: 0 0 14px; }
      .dest .value { font-family: ui-monospace, monospace; word-break: break-all; }
      .done { font-weight: 600; }
      button:disabled { opacity: .6; cursor: default; }
    `,
    render: `
      ${SERVER_CALL_JS}
      onData(function (d) {
        // Once saved, stay saved: a host re-delivering the result must not
        // bring back a form whose token is already spent.
        if (window.__yapSecretSaved) return;
        var root = document.getElementById("root");
        if (!d || !d.request_id || !d.token) {
          root.innerHTML = '<div class="card muted">No form data reached this widget. Ask for a new secret form.</div>';
          return;
        }
        var base = "/v1/secret-requests/" + encodeURIComponent(d.request_id);
        // Only data the server built is shown: the page's own, or the form
        // fetched from the server when the data came through a host.
        loadView(d, base + "/view", function (form) { show(root, d, base, form); },
          function (message) { root.innerHTML = '<div class="card err">' + esc(message) + '</div>'; requestAnimationFrame(announceHeight); });
      });
      function show(root, d, base, form) {
        var fields = Array.isArray(form.fields) ? form.fields : [];
        var dests = Array.isArray(form.destinations) ? form.destinations : [];
        var html = '<form class="card" id="secret-form" autocomplete="off" novalidate>' +
          '<p><strong>' + esc(form.service_name) + '</strong></p>';
        if (dests.length) {
          html += '<div class="dest"><p class="muted">These secrets are sent to:</p>' + destinationsHtml(dests) + '</div>';
        }
        html += '<p class="muted">Each value goes straight to the server. Nobody can read it back afterwards, the assistant included.</p>';
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i] || {};
          html += '<label class="field" for="secret-' + i + '"><span class="label">' + esc(f.label || f.path) + '</span>' +
            '<span class="muted">' + esc(f.path) + (f.set ? ' (already set: leave blank to keep it)' : '') + '</span>' +
            (f.description ? '<span class="muted">' + esc(f.description) + '</span>' : '') +
            '<input type="password" id="secret-' + i + '" autocomplete="new-password" spellcheck="false" autocapitalize="off"></label>';
        }
        var login = providerLogin(d);
        var keys = keyLoginOn(form.logins);
        if (login) {
          html += loggedInHtml(login);
        } else {
          if (!keys) html += '<p class="muted">Saving needs your login.</p>';
          html += providerLinksHtml(d, form.logins, "secret-input");
          if (keys) {
            html += '<label class="field" for="secret-key"><span class="label">Your access key</span>' +
              '<span class="muted">Saving needs your login. The key goes only to this Yap and is not stored.</span>' +
              '<input type="password" id="secret-key" autocomplete="off" spellcheck="false" autocapitalize="off"></label>';
          }
        }
        // Without a key field, saving waits for the provider login (the page after it has the button).
        html += (login || keys ? '<p><button type="submit" id="secret-save">Save</button></p>' : '') +
          '<p class="err" id="secret-msg" role="alert"></p></form>';
        root.innerHTML = html;
        var formEl = document.getElementById("secret-form");
        var save = document.getElementById("secret-save");
        var msg = document.getElementById("secret-msg");
        function say(text) { msg.textContent = text; requestAnimationFrame(announceHeight); }
        function say2(text) { var m = document.getElementById("secret-msg"); if (m) m.textContent = text; requestAnimationFrame(announceHeight); }
        formEl.addEventListener("submit", function (e) {
          e.preventDefault();
          var values = {};
          var count = 0;
          for (var i = 0; i < fields.length; i++) {
            var v = document.getElementById("secret-" + i).value;
            if (v) { values[fields[i].path] = v; count++; }
          }
          if (count === 0) { say("Fill in at least one field."); return; }
          var body = { token: d.token, values: values };
          if (login) {
            body.login_ticket = login.ticket;
          } else {
            var key = document.getElementById("secret-key");
            if (!key) { say("Log in to save."); return; }
            if (!key.value) { say("Enter your access key to save."); return; }
            body.access_key = key.value;
          }
          save.disabled = true;
          say("");
          serverCall(base + "/submit", body, function (_body) {
            window.__yapSecretSaved = true;
            root.innerHTML = '<div class="card done">Saved</div>';
            requestAnimationFrame(announceHeight);
          }, function (message) {
            var text = message || "Saving failed. Ask for a new secret form and try again.";
            // A provider login is good for one attempt: offer the logins again.
            if (login) { d.login = null; show(root, d, base, form); say2(text); return; }
            save.disabled = false;
            say(text);
          });
        });
        requestAnimationFrame(announceHeight);
      }
    `,
  },

  "service-approve": {
    name: "service-approve",
    uri: `${UI_SCHEME_PREFIX}service-approve`,
    description:
      "Approve page for a service that waits for approval: shows, as the server has it, where the service sends data, its driver, allowed actions with their parameters, pins, settings, when its runs are cleared, and which secret paths are set (names only), with Approve and Reject. Approving needs the person's login: one of the instance's login providers, which opens in a tab of its own when the widget is in a host's frame, or a user access key, sent only to the instance the widget was served by; the page's token alone is not enough. Data: approval_request's _meta.data ({ request_id, token }).",
    descriptionWithoutKeys:
      "Approve page for a service that waits for approval: shows, as the server has it, where the service sends data, its driver, allowed actions with their parameters, pins, settings, when its runs are cleared, and which secret paths are set (names only), with Approve and Reject. Approving needs the person's login through one of the instance's login providers, which opens in a tab of its own when the widget is in a host's frame, where the person decides; the page's token alone is not enough. Data: approval_request's _meta.data ({ request_id, token }).",
    originHostable: true,
    style: `
      .dest { border: 2px solid var(--yap-border); border-radius: var(--border-radius-small, 8px); padding: 10px 12px; margin: 0 0 14px; }
      .dest .value, code, pre { font-family: ui-monospace, monospace; word-break: break-all; }
      pre { white-space: pre-wrap; margin: 4px 0 12px; font-size: .85em; }
      h2 { font-size: 1em; margin: 14px 0 4px; }
      .field .muted { display: block; }
      ul { margin: 4px 0 8px; padding-left: 18px; }
      .field input { display: block; width: 100%; margin-top: 6px; font: inherit; color: inherit; padding: 7px 10px;
                     border-radius: var(--border-radius-small, 8px); border: 1px solid var(--yap-border); background: var(--yap-bg); }
      .row { display: flex; gap: 8px; margin-top: 12px; }
      .done { font-weight: 600; }
      button:disabled { opacity: .6; cursor: default; }
    `,
    render: `
      ${SERVER_CALL_JS}
      onData(function (d) {
        // A decision is final: a re-delivered result must not bring the buttons back.
        if (window.__yapApprovalDone) return;
        var root = document.getElementById("root");
        if (!d || !d.request_id || !d.token) {
          root.innerHTML = '<div class="card muted">No approval data reached this widget. Ask for a new approval page.</div>';
          return;
        }
        var base = "/v1/service-approvals/" + encodeURIComponent(d.request_id);
        // What is shown is what the server has, never what the data says the
        // service is: in a host's frame the data came through the model.
        loadView(d, base + "/view", function (got) { show(root, d, base, got.view, got.fingerprint, got.logins); },
          function (message) { root.innerHTML = '<div class="card err">' + esc(message) + '</div>'; requestAnimationFrame(announceHeight); });
      });
      // Exact, so the page never rounds what is approved: the largest unit that divides it.
      function duration(s) {
        var units = [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
        for (var i = 0; i < units.length; i++) {
          if (s % units[i][0] === 0) { var n = s / units[i][0]; return n + " " + units[i][1] + (n === 1 ? "" : "s"); }
        }
        return s + " seconds";
      }
      function list(items) { return items.length ? '<ul>' + items.join("") + '</ul>' : '<p class="muted">None.</p>'; }
      function show(root, d, base, v, fingerprint, logins) {
        if (!v || !v.service) { root.innerHTML = '<div class="card err">This approval page could not be read. Ask for a new one.</div>'; return; }
        var dests = Array.isArray(v.destinations) ? v.destinations : [];
        var html = '<div class="card">' +
          '<p><strong>Approve service ' + esc(v.service.name) + '?</strong></p>' +
          (v.service.description ? '<p>' + esc(v.service.description) + '</p>' : '') +
          '<p class="muted">An assistant wrote this service. It stays off until a person who may edit this bundle\\'s services approves it.</p>';
        html += '<div class="dest"><p><strong>Where data goes</strong></p>' +
          (dests.length ? destinationsHtml(dests) : '<p class="muted">' + (v.driver && v.driver.egress ? 'This driver reaches the network; it names no destination setting. Check the settings below.' : 'This driver does not reach the network.') + '</p>') +
          '</div>';
        html += '<h2>Driver</h2><p><code>' + esc(v.driver && v.driver.name) + '</code>: ' + esc(v.driver && v.driver.description) + '</p>';
        if (v.driver && v.driver.writes && v.driver.writes.length) html += '<p>It writes ' + esc(v.driver.writes.join(" and ")) + ' into this bundle when it runs.</p>';
        var actions = (v.actions || []).map(function (a) {
          var ps = (a.params || []).map(function (p) { return '<code>' + esc(p.name) + '</code>' + (p.required ? ' (required)' : ''); });
          return '<li><code>' + esc(a.name) + '</code>: ' + esc(a.description) + (ps.length ? '<br><span class="muted">Parameters a run supplies: ' + ps.join(", ") + '</span>' : '') + '</li>';
        });
        html += '<h2>Allowed actions</h2>' + list(actions);
        var pins = Object.keys(v.pins || {}).map(function (k) { return '<li><code>' + esc(k) + '</code> = <code>' + esc(String(v.pins[k])) + '</code></li>'; });
        html += '<h2>Pinned parameters</h2>' + list(pins);
        html += '<h2>Settings</h2><pre>' + esc(JSON.stringify(v.settings || {}, null, 2)) + '</pre>';
        html += '<h2>Run content</h2><p>' + (v.clear_runs_after
          ? 'The parameters and result of each run are cleared ' + esc(duration(v.clear_runs_after)) + ' after it finishes. That it ran, its errors and what it read and wrote stay in the run log.'
          : 'The parameters and result of each run stay in the run log until the run is removed from it.') + '</p>';
        var secrets = (v.secrets_set || []).map(function (p) { return '<li><code>' + esc(p) + '</code></li>'; });
        html += '<h2>Secrets set</h2>' + (secrets.length ? '<ul>' + secrets.join("") + '</ul>' : '<p class="muted">None.</p>') +
          '<p class="muted">Names only: nobody can read a secret back.</p>';
        if (v.approved) {
          html += '<p class="done">This service is approved already.</p></div>';
          root.innerHTML = html;
          requestAnimationFrame(announceHeight);
          return;
        }
        var login = providerLogin(d);
        var keys = keyLoginOn(logins);
        html += '<form id="approve-form" autocomplete="off" novalidate>' +
          (login ? loggedInHtml(login) : (keys ? '' : '<p class="muted">Approving needs your login.</p>') +
            providerLinksHtml(d, logins, "service-approve") +
            (keys ? '<label class="field" for="approve-key"><strong>Your access key</strong>' +
              '<span class="muted"> Approving needs your login. The key goes only to this Yap and is not stored.</span>' +
              '<input type="password" id="approve-key" autocomplete="off" spellcheck="false" autocapitalize="off"></label>' : '')) +
          // Without a key field, approving waits for the provider login (the page after it has the button).
          '<div class="row"><button type="button" id="approve-reject">Reject</button>' +
          (login || keys ? '<button type="submit" id="approve-ok">Approve</button>' : '') + '</div>' +
          '<p class="err" id="approve-msg" role="alert"></p></form></div>';
        root.innerHTML = html;
        var form = document.getElementById("approve-form");
        var ok = document.getElementById("approve-ok");
        var reject = document.getElementById("approve-reject");
        var key = document.getElementById("approve-key");
        var msg = document.getElementById("approve-msg");
        function say(text) { msg.textContent = text; requestAnimationFrame(announceHeight); }
        function busy(on) { if (ok) ok.disabled = on; reject.disabled = on; }
        function finish(text) {
          window.__yapApprovalDone = true;
          root.innerHTML = '<div class="card done">' + esc(text) + '</div>';
          requestAnimationFrame(announceHeight);
        }
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          var body = { token: d.token, decision: "approve", fingerprint: fingerprint };
          if (login) {
            body.login_ticket = login.ticket;
          } else {
            if (!key) { say("Log in to approve."); return; }
            if (!key.value) { say("Enter your access key to approve."); return; }
            body.access_key = key.value;
          }
          busy(true); say("");
          serverCall(base + "/decide", body,
            function () { if (key) key.value = ""; finish("Approved. " + v.service.name + " can run now."); },
            function (message) {
              var text = message || "Approving failed. Try again.";
              // A provider login is good for one attempt: offer the logins again.
              if (login) {
                d.login = null; show(root, d, base, v, fingerprint, logins);
                var m = document.getElementById("approve-msg"); if (m) m.textContent = text;
                return;
              }
              busy(false); say(text);
            });
        });
        reject.addEventListener("click", function () {
          busy(true); say("");
          serverCall(base + "/decide", { token: d.token, decision: "reject" },
            function () { finish("Rejected. " + v.service.name + " stays off."); },
            function (message) { busy(false); say(message || "Rejecting failed. Try again."); });
        });
        requestAnimationFrame(announceHeight);
      }
    `,
  },
};

export function escapeForInlineJson(json: string): string {
  return json.replace(/</g, "\\u003c");
}

/** Client-mode HTML is identical for a given widget (no per-call data), so the
 *  full template assembly is built once and reused for resources/read and
 *  show_widget. */
const clientHtmlCache = new Map<string, string>();

/**
 * Builds the complete, self-contained widget HTML. In client mode the page
 * waits for ui/render-data over postMessage; in origin mode the data is
 * embedded at serve time and there is no event channel.
 */
export function widgetHtml(name: string, mode: "client" | "origin", data?: unknown, baseUrl?: string): string {
  const def = WIDGETS[name];
  if (!def) throw new Error(`unknown widget ${name}`);
  return renderWidget(def, mode, data, baseUrl);
}

/** widgetHtml for a definition in hand, registered in WIDGETS or not. */
export function renderWidget(def: WidgetDef, mode: "client" | "origin", data?: unknown, baseUrl?: string): string {
  const cacheKey = `${def.name}\n${baseUrl ?? ""}`;
  const cached = mode === "client" ? clientHtmlCache.get(cacheKey) : undefined;
  if (cached) return cached;
  // The instance this page was served by, baked in by the server. A widget
  // that sends a person's input (a secret, an access key) or shows what they
  // approve talks to this and nothing else, never to a URL in its data: in a
  // host's frame the data comes from the model, which could be steered to
  // point it at a server of its own.
  const baseScript =
    baseUrl !== undefined ? `<script>window.__YAP_BASE__ = ${escapeForInlineJson(JSON.stringify(baseUrl.replace(/\/+$/, "")))};</script>` : "";
  const dataScript =
    mode === "origin" ? `<script>window.__YAP_DATA__ = ${escapeForInlineJson(JSON.stringify(data ?? {}))};</script>` : "";
  // The widget's own style + render, embedded as inert JSON so the shell can
  // recover and mount it IN PLACE when a host re-mounts with only tool-input
  // (no inline render) — no nested iframe, which strict hosts block.
  const srcScript = `<script type="application/json" data-yap-src>${escapeForInlineJson(
    JSON.stringify({ style: def.style, render: def.render }),
  )}</script>`;
  const html = `<!doctype html>
<html data-yap-mode="${mode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>yap ${def.name}</title>
<style>${BASE_STYLE}${def.style}</style>
</head>
<body>
<div id="root"></div>
${baseScript}
${dataScript}
${srcScript}
<script>
(function () {
${BRIDGE_JS}
${def.render}
})();
</script>
</body>
</html>`;
  if (mode === "client") clientHtmlCache.set(cacheKey, html);
  return html;
}
