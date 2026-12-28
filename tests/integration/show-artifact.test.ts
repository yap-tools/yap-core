/**
 * show_artifact: what the model gets back (never the page), the ui:// resource
 * it points the host at, and that every tool but artifact_data asks the host to
 * keep widgets away from it. What the widget does is in unit/artifact-widget.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

describe("show_artifact", () => {
  let app: TestApp;
  let alice: ApiClient;
  let mcp: McpTestClient;
  let outsider: McpTestClient;
  let spaceId: string;
  let otherSpaceId: string;
  let bundleId: string;
  let artifactId: string;

  beforeAll(async () => {
    app = await bootTestApp();
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const key = (await sysadmin.post("/v1/users", { name: "Alice" })).body.initialKey.key;
    alice = apiClient(app.baseUrl, key);
    mcp = await connectMcp(app.baseUrl, key);
    outsider = await connectMcp(app.baseUrl, (await sysadmin.post("/v1/users", { name: "Bob" })).body.initialKey.key);
    spaceId = (await alice.post("/v1/spaces", { name: "Studio" })).body.id;
    otherSpaceId = (await alice.post("/v1/spaces", { name: "Other" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "Days" })).body.id;
    artifactId = (await alice.post(`/v1/bundles/${bundleId}/artifacts`, { name: "Day sheet", description: "Today's work", html: "<h1>SECRET-MARKER</h1>" })).body.id;
  });

  afterAll(async () => {
    await mcp.close();
    await outsider.close();
    await app.stop();
  });

  const show = (client: McpTestClient, args: Record<string, unknown> = {}) =>
    client.callRaw("show_artifact", { space_id: spaceId, bundle_id: bundleId, artifact: "Day sheet", ...args });

  it("answers by name or id with ids, name and description, and never the html", async () => {
    for (const artifact of ["Day sheet", artifactId]) {
      const res = await show(mcp, { artifact });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({ space_id: spaceId, bundle_id: bundleId, artifact_id: artifactId, name: "Day sheet", description: "Today's work" });
      expect(JSON.stringify(res)).not.toContain("SECRET-MARKER");
      expect(res.content).toHaveLength(1);
      expect(res.content[0].text).toContain('"Day sheet"');
      expect(res.content[0].text).toContain("Today's work");
      expect(res.content[0].text).toContain("needs a host that shows widgets");
    }
  });

  it("refuses an unknown artifact, a bundle of another space, and a user without access", async () => {
    for (const [client, args] of [[mcp, { artifact: "Nope" }], [mcp, { space_id: otherSpaceId }], [outsider, {}]] as const) {
      const res = await show(client, args);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("not_found");
    }
  });

  it("points at its own resource, which asks for connections and no frames", async () => {
    const tool = (await mcp.client.listTools()).tools.find((t) => t.name === "show_artifact")!;
    const origin = new URL(app.baseUrl).origin;
    expect((tool._meta as any).ui).toEqual({ visibility: ["model"], resourceUri: "ui://yap/artifact", csp: { connectDomains: [origin] } });
    const content = (await mcp.client.readResource({ uri: "ui://yap/artifact" })).contents[0] as any;
    expect(content.mimeType).toBe("text/html;profile=mcp-app");
    expect(content._meta.ui).toEqual({ csp: { connectDomains: [origin] } });
    expect(content.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=/i);
  });

  it("is not a widget show_widget can render", async () => {
    expect((await mcp.callRaw("show_widget", { widget: "artifact" })).isError).toBe(true);
  });

  it("every tool but artifact_data is marked for the model only", async () => {
    for (const tool of (await mcp.client.listTools()).tools) {
      expect((tool._meta as any)?.ui?.visibility, tool.name).toEqual([tool.name === "artifact_data" ? "app" : "model"]);
    }
  });
});
