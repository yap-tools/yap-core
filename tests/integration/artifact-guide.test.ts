/**
 * The guide to writing an artifact's page: agents get docs/artifacts.md through
 * `help`, the package ships it, and what it says of ops and limits is so.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_ARTIFACT_HTML_BYTES } from "../../src/core/artifacts.js";
import { ASSET_TYPES, MAX_ARTIFACT_ASSET_BYTES, MAX_ASSET_BYTES, MAX_ASSETS_PER_ARTIFACT } from "../../src/core/assets.js";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../../src/core/pagination.js";
import { ARTIFACT_OPS, WIDGET_OPS } from "../../src/mcp/artifactData.js";
import { ARTIFACT_LIMITS } from "../../src/widgets/artifact.js";
import { apiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

const ROOT = resolve(import.meta.dirname, "../..");
const guide = readFileSync(join(ROOT, "docs/artifacts.md"), "utf8");

describe("the artifact guide", () => {
  let app: TestApp;
  let mcp: McpTestClient;

  beforeAll(async () => {
    app = await bootTestApp();
    const user = await apiClient(app.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Alice" });
    mcp = await connectMcp(app.baseUrl, user.body.initialKey.key);
  });

  afterAll(async () => {
    await mcp.close();
    await app.stop();
  });

  const help = async (args?: Record<string, unknown>) => (await mcp.callRaw("help", args)).content[0].text as string;

  it("is what help returns for its topic, and the overview points to it", async () => {
    expect(await help({ topic: "artifacts" })).toBe(guide);
    const overview = await help();
    expect(overview).toContain("# Yap reference");
    expect(overview).toContain('{topic: "artifacts"}');
    expect((await mcp.callRaw("help", { topic: "nope" }).catch(() => ({ isError: true }))).isError).toBe(true);
  });

  it("is named where an agent decides to write one", async () => {
    expect(mcp.client.getInstructions()).toContain('help {topic: "artifacts"}');
    const { second_tier } = (await mcp.call("load")).tools.call;
    const names = ["create_artifact", "update_artifact", "patch_artifact"];
    const full = (await mcp.call("get_tools", { names })).second_tier;
    for (const name of names) {
      expect(second_tier[name].summary, name).toMatch(/\(read help \{topic: "artifacts"\} before .*html\)\.$/);
      expect(full[name].description.startsWith(second_tier[name].summary), name).toBe(true);
    }
  });

  it("shows images by data URL, there and wherever else a page is described", async () => {
    expect(guide).toContain("img.src = await yap.dataURL(ref)");
    const described = [
      await help(),
      (await mcp.call("get_tools", { names: ["create_artifact"] })).second_tier.create_artifact.description,
      ...["README.md", "skills/yap/reference.md"].map((file) => readFileSync(join(ROOT, file), "utf8")),
    ];
    for (const text of described) {
      expect(text).toContain("yap.dataURL(");
      expect(text).not.toContain("createObjectURL");
    }
  });

  it("ships in the server package", () => {
    expect(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).files).toContain("docs/artifacts.md");
  });

  it("names every op a page has, and the limits as they are", () => {
    for (const op of ARTIFACT_OPS.filter((op) => !WIDGET_OPS.includes(op))) expect(guide, op).toContain(`\`${op}\``);
    expect(guide).toContain(`At most ${ARTIFACT_LIMITS.atOnce} calls run at once and ${ARTIFACT_LIMITS.perMinute} start`);
    expect(guide).toContain(`gives ${DEFAULT_LIMIT} items unless \`limit\` says otherwise, ${MAX_LIMIT} at most`);
    expect(guide).toContain(`at most ${MAX_ARTIFACT_HTML_BYTES / 1024 / 1024} MB`);
    expect(guide).toContain(
      `An asset is at most ${MAX_ASSET_BYTES / 1024 / 1024} MB. An artifact has at most ${MAX_ASSETS_PER_ARTIFACT}, ${MAX_ARTIFACT_ASSET_BYTES / 1024 / 1024} MB together`,
    );
    for (const rule of ["chart.js@4.4.0/dist/chart.umd.min.js", "`latest`", "tarball", "same download", "Without such a digest, stop"]) expect(guide, rule).toContain(rule);
    for (const type of ASSET_TYPES) expect(guide, type).toContain(`\`${type}\``);
  });

  it("has examples whose script parses and keeps to the guide's own rules", () => {
    const examples = [...guide.matchAll(/```html\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(examples).toHaveLength(2);
    for (const html of examples) {
      const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
      expect(() => new Function(script)).not.toThrow();
      expect(html).not.toMatch(/innerHTML|<form|confirm\(|alert\(|localStorage|https?:/);
      // The page's policy runs no handler attributes.
      expect(html.replace(/<script>[\s\S]*<\/script>/, "")).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    }
  });
});
