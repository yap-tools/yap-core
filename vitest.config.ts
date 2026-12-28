import { globSync, readFileSync } from "node:fs";

import { defineConfig } from "vitest/config";

const TESTS = "tests/**/*.test.ts";

/** The tests that talk to /mcp through tests/helpers/mcp.ts, whose client follows YAP_TEST_MCP_REVISION. */
const mcpTests = () => globSync(TESTS).filter((file) => readFileSync(file, "utf8").includes("helpers/mcp.js"));

export default defineConfig({
  test: {
    // Set, the revision picks a second pass (`npm run test:mcp`): only the tests it makes a difference to.
    include: process.env.YAP_TEST_MCP_REVISION ? mcpTests() : [TESTS],
    testTimeout: 20000,
    hookTimeout: 20000,
    // Postgres integration tests share one database; run files serially there.
    fileParallelism: !process.env.YAP_TEST_PG_URL,
    // No test reaches GitHub for the newest yap; the update-notice tests turn it back on.
    env: { YAP_NO_UPDATE_NOTICE: "1" },
  },
});
