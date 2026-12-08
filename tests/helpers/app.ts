/**
 * Boots a full Yap server (MCP + REST on one port) against a fresh database
 * for integration tests.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBlobStore, type BlobStore } from "../../src/blob/index.js";
import { loadConfig, type YapConfig } from "../../src/config.js";
import { loadExternalDrivers } from "../../src/core/drivers/load.js";
import { createDb, type Db } from "../../src/db/index.js";
import type { BuildInfo } from "../../src/instance/version.js";
import { createLogger, type YapLogger } from "../../src/logger.js";
import { retryOnPortInUse } from "../../src/rest/ports.js";
import { buildServer, createDriverRegistry, type YapServer } from "../../src/server.js";
import { getFreePort } from "./ports.js";

export const TEST_SYSADMIN_KEY = "test-sysadmin-key-0123456789abcdef";

export function testEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    YAP_SYSADMIN_KEY: TEST_SYSADMIN_KEY,
    YAP_MASTER_KEY: randomBytes(32).toString("base64"),
    YAP_SQLITE_PATH: ":memory:",
    YAP_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), "yap-blobs-")),
    ...overrides,
  };
}

export interface TestApp {
  server: YapServer;
  config: YapConfig;
  db: Db;
  blob: BlobStore;
  /** The logger the whole server (REST env, MCP env, runs layer) writes to —
   *  pass one in to capture what a test's operator-side output would say. */
  logger: YapLogger;
  baseUrl: string;
  stop(): Promise<void>;
}

export async function bootTestApp(
  envOverrides: Record<string, string> = {},
  db?: Db,
  logger?: YapLogger,
  build?: BuildInfo,
): Promise<TestApp> {
  const env = testEnv();
  const quiet =
    logger ?? createLogger({ debug() {}, info() {}, log() {}, warn() {}, error: console.error.bind(console) });
  let database = db;
  // The base URL names the public port, so it is chosen before the server is
  // built; if another socket takes it first, the whole boot runs again.
  const { server, config, blob } = await retryOnPortInUse(async () => {
    const port = await getFreePort();
    const config = loadConfig({
      ...env,
      YAP_PORT: String(port),
      YAP_HOST: "127.0.0.1",
      YAP_BASE_URL: `http://127.0.0.1:${port}`,
      ...envOverrides,
    });
    if (!database) {
      database = await createDb(config.db);
      await database.migrate();
    }
    const blob = await createBlobStore(config);
    // Mirrors serve.ts: the operator's drivers are loaded into the registry
    // before the server is built, so tests exercise the real loader.
    const registry = createDriverRegistry(config);
    await loadExternalDrivers(config.driversDir, registry, quiet);
    const server = buildServer(config, database, blob, quiet, registry, build);
    try {
      await server.start();
    } catch (err) {
      await server.stop();
      throw err;
    }
    return { server, config, blob };
  });
  return {
    server,
    config,
    db: database!,
    blob,
    logger: quiet,
    baseUrl: config.baseUrl,
    stop: async () => {
      await server.stop();
      await database!.close();
    },
  };
}

/** The key-login settings of an instance with key login on and no providers: what core functions taking a KeyLoginConfig need in a test. */
export const KEY_LOGIN_ON = { keyLogin: true, oidc: { providers: [], signup: false, allow: [] } };
