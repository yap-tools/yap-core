/**
 * The artifact widget (ui://yap/artifact): shows one artifact's page and stands
 * between that page and everything else. Reference: docs/artifact-frame.md.
 *
 * Two pieces of script live here. FRAME_JS runs inside the page's frame, ahead
 * of the page, and is no more trusted than the page is: it only makes the `yap`
 * object. The widget's render holds the host bridge, so every rule about what a
 * page may do is enforced there.
 *
 * The page cannot reach the widget's document: it runs in a sandboxed frame of
 * an opaque origin. What it can do is send messages, so the widget takes them
 * from one place only, a message port the frame hands over once before any of
 * the page's code has run.
 */
import { escapeForInlineJson, UI_SCHEME_PREFIX, type WidgetDef } from "./registry.js";

/**
 * The page's own policy, the first thing in its document so nothing precedes
 * it. A srcdoc frame also inherits the widget's policy; this one holds whatever
 * the host allows. `script-src-attr` stops handler attributes such as `onerror=`,
 * the common way a value put into `innerHTML` runs script; it leaves script
 * elements and handlers set from script alone. `webrtc` is not enforced by
 * today's browsers.
 */
export const ARTIFACT_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "script-src-attr 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join("; ");

/** What a page may ask for: calls running at once, and started in any 60 seconds. A file or an asset counts as a call. */
export const ARTIFACT_LIMITS = { atOnce: 20, perMinute: 120 } as const;

/** Runs in the frame. `boot` is {key, context}: the one-time key that proves the port is this document's. */
const FRAME_JS = String.raw`function (boot) {
  var channel = new MessageChannel(), port = channel.port1, waiting = {}, nextId = 1;
  parent.postMessage({ yapFrame: boot.key }, "*", [channel.port2]);
  port.onmessage = function (e) {
    var w = waiting[e.data.id];
    if (!w) return;
    delete waiting[e.data.id];
    if (!e.data.error) { w.resolve(e.data.result); return; }
    w.reject(yapError(e.data.error));
  };
  function yapError(error) {
    var err = new Error(error.message);
    err.name = "YapError";
    err.code = error.code;
    if (error.details !== undefined) err.details = error.details;
    return err;
  }
  function ask(message) {
    return new Promise(function (resolve, reject) {
      message.id = nextId++;
      port.postMessage(message);
      waiting[message.id] = { resolve: resolve, reject: reject };
    });
  }
  // The blob is made here, so a blob: address for it belongs to this page.
  function file(ref) {
    return ask({ kind: "file", file: String(ref) }).then(function (f) { return new Blob([f.bytes], { type: f.type }); });
  }
  // For images: not every host shows one from a blob: address.
  function dataURL(ref) {
    return file(ref).then(function (blob) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(reader.result); };
        reader.onerror = reader.onabort = function () { reject(yapError({ code: "internal", message: "the file could not be read" })); };
        reader.readAsDataURL(blob);
      });
    });
  }
  // The artifact's assets, by name. Each is fetched once; what came is kept, so
  // a second call for a script waits for the first and never runs it again. A
  // fetch that failed is forgotten, so it can be tried again.
  var assets = new Map(), used = new Map(), running = false;
  function asset(name) {
    name = String(name);
    if (!assets.has(name)) {
      var got = ask({ kind: "asset", name: name });
      assets.set(name, got);
      got.catch(function () { assets.delete(name); });
    }
    return assets.get(name);
  }
  function once(name, wanted, use) {
    return asset(name).then(function (a) {
      if (!wanted.test(a.mimeType)) throw yapError({ code: "invalid_request", message: "asset " + a.name + " is " + a.mimeType + ": " + howTo(a.mimeType) });
      if (!used.has(a.name)) used.set(a.name, new Promise(function (resolve) { resolve(use(a)); }));
      return used.get(a.name);
    });
  }
  function howTo(type) {
    return "use yap." + (type === "text/javascript" ? "script" : type === "text/css" ? "style" : "assetURL");
  }
  function insert(tag, text) {
    var el = document.createElement(tag);
    el.textContent = text;
    (document.head || document.documentElement).appendChild(el);
  }
  // An inline script runs as it is inserted, so an error in it, one of syntax
  // too, is raised before insert returns.
  function script(name) {
    return once(name, /^text\/javascript$/, function (a) {
      var failed = null;
      function note(e) { failed = failed || String(e.message); }
      addEventListener("error", note);
      running = true;
      try { insert("script", a.text); } finally { running = false; removeEventListener("error", note); }
      if (failed) throw yapError({ code: "script_failed", message: "asset " + a.name + ": " + failed.replace(/^Uncaught /, "") });
    });
  }
  function style(name) {
    return once(name, /^text\/css$/, function (a) { insert("style", a.text); });
  }
  function assetURL(name) {
    return once(name, /^(image|font)\//, function (a) { return "data:" + a.mimeType + ";base64," + a.base64; });
  }
  Object.defineProperty(window, "yap", { value: Object.freeze({
    context: boot.context,
    call: function (op, params) { return ask({ kind: "call", op: op, params: params }); },
    file: file,
    dataURL: dataURL,
    script: script,
    style: style,
    assetURL: assetURL
  }) });

  function report(message) {
    // Browsers raise this one as an error, but it only means a frame was skipped.
    if (/ResizeObserver loop/.test(message)) return;
    // WebKit keeps the text of an error thrown outside a promise to itself here.
    if (/^Script error\.?$/.test(message)) message = "this browser does not say which. Errors in async functions are named.";
    port.postMessage({ kind: "error", message: message.replace(/^Uncaught (\(in promise\) )?/, "") });
  }
  // While an asset runs, its error is yap.script's to tell.
  addEventListener("error", function (e) { if (!running) report(String(e.message)); });
  addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    report(r && r.message ? (r.code ? r.code + ": " : "") + r.message : String(r));
  });

  // The page's height, sent whenever it changes. A page sized by its viewport
  // (min-height: 100vh plus padding, say) answers every resize with another
  // change, so of the changes a resize causes only the first is passed on.
  var last = 0, width = innerWidth, resized = false, echoes = 0, queued = false;
  function height() {
    var html = document.documentElement, body = document.body;
    var h = Math.max(html.getBoundingClientRect().height, body ? body.scrollHeight : 0);
    // Everything positioned out of the flow: the flow has no height to go by.
    if (h < 40) h = Math.max(h, html.scrollHeight);
    return Math.ceil(h);
  }
  function measure() {
    queued = false;
    var echo = resized, h = height();
    resized = false;
    if (h === last) { if (echo) echoes = 0; return; }
    last = h;
    if (echo && ++echoes > 1) return;
    port.postMessage({ kind: "height", height: h });
  }
  function queue() { if (!queued) { queued = true; requestAnimationFrame(measure); } }
  addEventListener("resize", function () {
    if (innerWidth !== width) { width = innerWidth; echoes = 0; } else resized = true;
    queue();
  });
  addEventListener("load", queue, true);
  new ResizeObserver(queue).observe(document.documentElement);
  new MutationObserver(queue).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}`;

const inline = (value: unknown): string => escapeForInlineJson(JSON.stringify(value));

/** The frame's document is HEAD, the boot JSON, BOOT_END and then the artifact's HTML. */
const HEAD = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PAGE_CSP}"><script>(${FRAME_JS})(`;
const BOOT_END = ");</script>";

const RENDER_JS = `
  var HEAD = ${inline(HEAD)}, BOOT_END = ${inline(BOOT_END)};
  var AT_ONCE = ${ARTIFACT_LIMITS.atOnce}, PER_MINUTE = ${ARTIFACT_LIMITS.perMinute};
${String.raw`
  var root = document.getElementById("root");
  var shown = null;     // the id of the artifact whose page is up
  var attempt = 0;      // counts tries at opening: only the newest one's answer is used
  var settled = false;  // the call's own result has come, and has the last word
  var input = null;     // the tool call's own arguments: the way back in after a re-mount
  var inputTimer = null;

  function failure(code, message, details) { return { code: code, message: message, details: details }; }
  // The bridge reports the body's height, which follows the page's frame both
  // ways and leaves out the padding that keeps clear of the host's controls.
  var fit = announceHeight;
  function note(className, text) {
    var p = document.createElement("p");
    p.className = className;
    p.textContent = text;
    return p;
  }
  function say(className, text) { root.replaceChildren(note(className, text)); fit(); }

  function textOf(result) {
    var part = ((result && result.content) || []).filter(function (c) { return c.type === "text"; })[0];
    return part ? part.text : "";
  }

  // One artifact_data call through the host, as the connected user.
  function artifactData(id, op, params) {
    return request("tools/call", { name: "artifact_data", arguments: { artifact_id: id, op: op, params: params || {} } }).then(
      function (reply) {
        var text = textOf(reply);
        if (reply && reply.isError) throw failure("internal", text || "the call failed");
        var answer = null;
        try { answer = JSON.parse(text); } catch (_e) {}
        if (!answer) throw failure("internal", "the host returned no answer");
        if (!answer.ok) throw answer.error;
        return answer.result;
      },
      function (e) { throw failure("internal", "the host refused the call" + (e && e.message ? ": " + e.message : "")); });
  }

  // bundleId goes with a name: only an id finds its artifact alone.
  function open(ref, bundleId) {
    var mine = ++attempt;
    clearTimeout(inputTimer);
    say("muted", "Opening…");
    artifactData(ref, "open", bundleId ? { bundle_id: bundleId } : {}).then(function (page) {
      if (mine === attempt) show(page);
    }).catch(function (e) {
      if (mine !== attempt) return;
      settled = false;
      say("err", "The artifact could not be opened: " + (e && e.message ? e.message : e));
    });
  }
  // The call failed or was cancelled: whatever its input opened goes too.
  function stop(className, text) {
    attempt++;
    shown = null;
    clearTimeout(inputTimer);
    say(className, text);
  }

  function show(page) {
    var host = window.__yapHostContext || {};
    var theme = host.theme === "dark" || host.theme === "light" ? host.theme
      : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    var key = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    var boot = { key: key, context: {
      name: page.name, description: page.description, bundle: page.bundle, item_types: page.item_types, role: page.role, theme: theme
    } };

    // Where a frame may go is its parent document's to say. With no address
    // allowed the page cannot leave for another one, nor frame one itself; the
    // page's own document, given inline, is not an address.
    var lock = document.createElement("meta");
    lock.httpEquiv = "Content-Security-Policy";
    lock.content = "frame-src 'none'";
    document.head.appendChild(lock);

    var frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.title = page.name;
    frame.style.colorScheme = theme;
    var error = note("err", "");
    error.hidden = true;

    window.addEventListener("message", function claim(e) {
      // The window stays the same when its document is replaced, so the window
      // alone proves nothing; the key was only ever in the first document.
      if (e.source !== frame.contentWindow || !e.data || e.data.yapFrame !== key || !e.ports[0]) return;
      window.removeEventListener("message", claim);
      serve(e.ports[0], page, frame, error);
    });
    frame.srcdoc = HEAD + JSON.stringify(boot).replace(/</g, "\\u003c") + BOOT_END + page.html;
    root.replaceChildren(error, frame);
    shown = page.id;
    fit();
  }

  // Everything a page can ask for. The artifact id is ours, never the page's.
  function serve(port, page, frame, error) {
    var id = page.id, running = 0, started = [];
    function run(m) {
      if (m.kind === "file") return readFile(id, m.file);
      if (m.kind === "asset") return readAsset(page, m.name);
      if (typeof m.op !== "string") throw failure("invalid_request", "op must be a string");
      if (m.op === "open" || m.op === "asset") throw failure("invalid_request", 'unknown op "' + m.op + '"');
      return artifactData(id, m.op, m.params);
    }
    function limited() {
      var now = Date.now();
      started = started.filter(function (t) { return now - t < 60000; });
      if (running >= AT_ONCE) return "too many calls at once (limit " + AT_ONCE + ")";
      if (started.length >= PER_MINUTE) return "too many calls (limit " + PER_MINUTE + " a minute)";
      started.push(now);
      return "";
    }
    port.onmessage = function (e) {
      var m = e.data;
      if (!m) return;
      if (m.kind === "height" && m.height > 0) { frame.style.height = Math.min(m.height, 10000) + "px"; fit(); return; }
      if (m.kind === "error") { error.textContent = "The page has an error: " + String(m.message).slice(0, 500); error.hidden = false; fit(); return; }
      if (m.kind !== "call" && m.kind !== "file" && m.kind !== "asset") return;
      function refuse(err) {
        err = err || {};
        port.postMessage({ id: m.id, error: failure(String(err.code || "internal"), String(err.message || "the call failed"), err.details) });
      }
      var over = limited();
      if (over) { refuse(failure("too_many_requests", over)); return; }
      running++;
      new Promise(function (resolve) { resolve(run(m)); }).then(function (result) {
        // A file's bytes are handed over rather than copied.
        port.postMessage({ id: m.id, result: result }, m.kind === "file" ? [result.bytes] : []);
      }).catch(refuse).then(function () { running--; });
    };
  }

  // Only what the artifact was opened with, at that revision. The bytes come in
  // the answer itself, checked by the server: nothing is fetched.
  function readAsset(page, name) {
    var pinned = (page.assets || []).filter(function (a) { return a.name === name; })[0];
    if (!pinned) throw failure("not_found", 'the artifact has no asset "' + name + '": add it to the artifact\'s assets');
    return artifactData(page.id, "asset", { name: pinned.name, revision: pinned.revision });
  }

  // The page has no network, so its files are fetched here. ref is a file's id
  // or the file:// reference an item holds.
  function readFile(id, ref) {
    return artifactData(id, "show_file", { ref: "file://" + String(ref).replace(/^file:\/\//, "") }).then(function (file) {
      return fetch(file.url).then(function (res) {
        if (!res.ok) throw 0;
        return res.arrayBuffer();
      }).then(function (bytes) {
        return { bytes: bytes, type: file.mime_type || "application/octet-stream" };
      }, function () { throw failure("bad_gateway", "the file's bytes could not be fetched"); });
    });
  }

  function openInput() {
    if (input && input.artifact) open(String(input.artifact), input.bundle_id && String(input.bundle_id));
    else say("err", "No artifact was named.");
  }
  // What the host says apart from the result's data (that comes through onData).
  window.__yapOnHost = function (method, params) {
    if (settled) return;
    if (method === "ui/notifications/tool-input") {
      input = params && params.arguments;
      if (typeof input === "string") { try { input = JSON.parse(input); } catch (_e) { input = null; } }
      // The result normally follows. A host that re-mounts the widget may
      // replay the input alone, so without one the input has to do.
      clearTimeout(inputTimer);
      inputTimer = setTimeout(openInput, 1500);
    } else if (method === "ui/notifications/tool-result") {
      if (params && params.isError) {
        stop("err", textOf(params) || "The artifact could not be opened.");
      } else if (!shown) {
        // The data follows through onData, unless the host dropped it.
        clearTimeout(inputTimer);
        inputTimer = setTimeout(openInput, 0);
      }
    } else if (method === "ui/notifications/tool-cancelled") {
      stop("muted", "Cancelled.");
    }
  };
  onData(function (d) {
    if (settled || !d || !d.artifact_id) return;
    settled = true;
    clearTimeout(inputTimer);
    if (shown !== d.artifact_id) open(String(d.artifact_id));
  });
`}`;

/** Not one of WIDGETS: show_widget and the origin pages take those, and an artifact opens through show_artifact alone. */
export const ARTIFACT_WIDGET: WidgetDef = {
  name: "artifact",
  uri: `${UI_SCHEME_PREFIX}artifact`,
  description: "Shows an artifact's page in a locked frame. The template for show_artifact.",
  originHostable: false,
  // The page brings its own inset; only the widget's own lines need one.
  style: `
  body { padding: 0; }
  #root p { margin: 0; padding: 12px 18px; overflow-wrap: anywhere; }
  iframe { display: block; width: 100%; height: 360px; border: 0; }
`,
  render: RENDER_JS,
};
