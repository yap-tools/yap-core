/**
 * Host check for artifact assets — NOT part of the server.
 *
 * Boots a real server with a database in memory, publishes a script, a style,
 * an image and a font, and opens two artifacts that share them in headless
 * Chromium: the real widget, in a sandboxed frame with the policy MCP Apps hosts
 * give a widget, its calls going to the real /mcp. Then it checks what the two
 * pages show, that a script asked for twice ran once, that an undeclared asset
 * is refused, and that the browser asked the network for nothing at all.
 *
 *   npm install --no-save playwright-core
 *   CHROMIUM=/path/to/chromium npx tsx scripts/check-artifact-assets.ts
 *
 * SCREENSHOT=<file.png> also saves what it saw.
 */
import { bootTestApp, TEST_SYSADMIN_KEY } from "../tests/helpers/app.js";
import { apiClient } from "../tests/helpers/api.js";
import { connectMcp } from "../tests/helpers/mcp.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** One glyph, "A": a bar three times as wide as the letter is high, so its width shows that the font is in use. */
const FONT = "AAEAAAAKAIAAAwAgT1MvMkE4RlsAAAEoAAAAYGNtYXAADACUAAABkAAAADRnbHlmJotFAAAAAcwAAAAYaGVhZDkbilQAAACsAAAANmhoZWEOdgtXAAAA5AAAACRobXR4DawAAAAAAYgAAAAIbG9jYQAMAAAAAAHEAAAABm1heHAABAAGAAABCAAAACBuYW1lAJxfyAAAAeQAAAA8cG9zdAADAAAAAAIgAAAAIAABAAAAAQAAKh+aX18PPPUAAwPoAAAAAOdYo1wAAAAA51ijXAAAAAALVAK8AAAAAwACAAAAAAAAAAEAAAMg/zgAAAu4AAAAZAtUAAEAAAAAAAAAAAAAAAAAAAACAAEAAAACAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwbWAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAPz8/PwAAAEEAQQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAB9AAAC7gAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQAIAAAAAQABAABAAAAQf//AAAAQf///8AAAQAAAAAAAAAAAAwAAAABAAAAAAtUArwAAwAAMREhEQtUArz9RAAAAAQANgABAAAAAAABAAEAAAABAAAAAAACAAEAAQADAAEECQABAAIAAgADAAEECQACAAIABFdSAFcAUgADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const NAMES = ["count.js", "base.css", "dot.png", "wide.ttf"];
/** What a host allows a widget that asks for connections to its own server and no more. */
const HOST_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src http://127.0.0.1:*";

const page = (title: string) => `<h1>${title}</h1><img id="dot"><span id="wide" style="font: 20px serif">AAAA</span><pre id="out">waiting</pre>
<script>
  (async () => {
    const out = document.getElementById("out"), wide = document.getElementById("wide"), dot = document.getElementById("dot");
    const before = wide.getBoundingClientRect().width;
    await Promise.all([yap.script("count.js"), yap.script("count.js"), yap.style("base.css")]);
    await yap.script("count.js");
    dot.src = await yap.assetURL("dot.png");
    await dot.decode();
    document.fonts.add(await new FontFace("Wide", "url(" + await yap.assetURL("wide.ttf") + ")").load());
    wide.style.fontFamily = "Wide";
    const refused = await yap.script("undeclared.js").then(() => "ran", (e) => e.code);
    out.textContent = JSON.stringify({
      runs: window.runs, colour: getComputedStyle(document.querySelector("h1")).color, image: dot.naturalWidth,
      font: [before, wide.getBoundingClientRect().width], refused,
    });
  })().catch((e) => { document.getElementById("out").textContent = "failed: " + e.message; });
</script>`;

const { chromium } = (await import("playwright-core" as string).catch(() => {
  console.error("playwright-core is missing: npm install --no-save playwright-core");
  process.exit(2);
})) as any;

const app = await bootTestApp();
const { body: user } = await apiClient(app.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Checker" });
const api = apiClient(app.baseUrl, user.initialKey.key);
const mcp = await connectMcp(app.baseUrl, user.initialKey.key);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const problems: string[] = [];
try {
  const space = (await api.post("/v1/spaces", { name: "Check" })).body.id;
  const bundle = (await api.post(`/v1/spaces/${space}/bundles`, { name: "Check" })).body.id;
  for (const asset of [
    { name: "count.js", content: "window.runs = (window.runs || 0) + 1; // </script>" },
    { name: "base.css", content: "h1 { color: rgb(1, 2, 3); }" },
    { name: "dot.png", content_base64: PNG },
    { name: "wide.ttf", content_base64: FONT },
  ]) {
    const made = await api.post(`/v1/bundles/${bundle}/assets`, asset);
    if (made.status !== 201) throw new Error(`${asset.name}: ${JSON.stringify(made.body)}`);
  }
  const uri = "ui://yap/artifact";
  const widget = ((await mcp.client.readResource({ uri })).contents[0] as { text: string }).text;
  const locked = widget.replace(/<head>/i, `<head><meta http-equiv="Content-Security-Policy" content="${HOST_POLICY}">`);
  if (locked === widget) throw new Error("the widget has no <head> to put the host's policy in");

  const tab = await browser.newPage();
  const requests: string[] = [];
  tab.on("request", (r: any) => void (/^(data|blob|about):/.test(r.url()) || requests.push(r.url())));
  tab.on("console", (m: any) => void (/Content Security Policy|Refused/.test(m.text()) && problems.push(m.text())));
  await tab.exposeFunction("callTool", (params: { name: string; arguments: Record<string, unknown> }) => mcp.callRaw(params.name, params.arguments));
  tab.on("pageerror", (e: Error) => void problems.push(e.message));
  // tsx names functions through a helper that the browser does not have.
  await tab.evaluate("globalThis.__name = (f) => f");
  // The host: it answers the widget's handshake, delivers the tool's result and passes calls on.
  await tab.evaluate(() => {
    const w = window as any;
    w.shows = new Map();
    addEventListener("message", async (e) => {
      const m = e.data, shown = w.shows.get(e.source);
      if (!shown || m?.jsonrpc !== "2.0") return;
      const send = (body: object) => (e.source as Window).postMessage({ jsonrpc: "2.0", ...body }, "*");
      if (m.method === "ui/initialize") send({ id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "check", version: "1" }, hostCapabilities: {}, hostContext: { theme: "light", displayMode: "inline" } } });
      if (m.method === "ui/notifications/initialized") send({ method: "ui/notifications/tool-result", params: shown });
      if (m.method === "tools/call") send({ id: m.id, result: await w.callTool(m.params) });
    });
  });
  for (const name of ["First", "Second"]) {
    const made = await api.post(`/v1/bundles/${bundle}/artifacts`, { name, description: "Check", html: page(name), assets: NAMES });
    if (made.status !== 201) throw new Error(JSON.stringify(made.body));
    const result = await mcp.callRaw("show_artifact", { space_id: space, bundle_id: bundle, artifact: name });
    await tab.evaluate(([html, result]: [string, unknown]) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.style.cssText = "width:600px;height:220px";
      document.body.append(frame);
      (window as any).shows.set(frame.contentWindow, result);
      frame.srcdoc = html;
    }, [locked, result]);
  }
  for (const [i, name] of ["First", "Second"].entries()) {
    const out = tab.frameLocator("iframe").nth(i).frameLocator("iframe").locator("#out");
    const deadline = Date.now() + 10_000;
    let text = "nothing";
    do {
      text = await out.textContent({ timeout: 10_000 }).catch(() => "no page");
      await new Promise((r) => setTimeout(r, 50));
    } while (text === "waiting" && Date.now() < deadline);
    console.log(`${name}: ${text}`);
    const saw = text.startsWith("{") ? JSON.parse(text) : {};
    if (saw.runs !== 1) problems.push(`${name}: the script ran ${saw.runs} times`);
    if (saw.colour !== "rgb(1, 2, 3)") problems.push(`${name}: the style is not in use`);
    if (saw.image !== 1) problems.push(`${name}: the image did not show`);
    if (!saw.font || Math.abs(saw.font[1] - 240) > 1 || saw.font[0] === saw.font[1]) problems.push(`${name}: the font is not in use`);
    if (saw.refused !== "not_found") problems.push(`${name}: an undeclared asset answered ${saw.refused}`);
  }
  if (process.env.SCREENSHOT) await tab.screenshot({ path: process.env.SCREENSHOT });
  console.log(`requests: ${requests.length}`);
  problems.push(...requests.map((url) => `asked the network for ${url}`));
  // The listener does hear requests: without this, none seen would prove nothing.
  await tab.goto(`${app.baseUrl}/healthz`).catch(() => {});
  if (requests.length === 0) problems.push("the request listener heard nothing, not even a page load");
} finally {
  await browser.close();
  await mcp.close().catch(() => {});
  await app.stop();
}
for (const problem of problems) console.error(`FAIL ${problem}`);
console.log(problems.length ? "failed" : "ok");
process.exit(problems.length ? 1 : 0);
