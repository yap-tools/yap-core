/**
 * Server start-up when the probed internal port is taken before fastmcp binds
 * it. The probe is replaced so a test can hand out a port another socket holds.
 */
import { createServer, type Server } from "node:net";
import { setImmediate } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBlobStore } from "../../src/blob/index.js";
import { loadConfig } from "../../src/config.js";
import { createDb, type Db } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { getFreeLoopbackPort } from "../../src/rest/edge.js";
import { startOnLoopbackPort } from "../../src/rest/ports.js";
import { buildServer, type YapServer } from "../../src/server.js";
import { bootTestApp, testEnv } from "../helpers/app.js";
import { listenOnLoopback } from "../helpers/ports.js";

vi.mock("../../src/rest/edge.js", async (importOriginal) => {
  const edge = await importOriginal<typeof import("../../src/rest/edge.js")>();
  return { ...edge, getFreeLoopbackPort: vi.fn(edge.getFreeLoopbackPort) };
});

const probe = vi.mocked(getFreeLoopbackPort);

describe("server start-up on a taken internal port", () => {
  let holder: Server;
  let taken: number;
  let db: Db;
  let server: YapServer;

  beforeEach(async () => {
    holder = createServer();
    taken = await listenOnLoopback(holder);
    const port = await getFreeLoopbackPort();
    const config = loadConfig(testEnv({ YAP_PORT: String(port), YAP_HOST: "127.0.0.1" }));
    db = await createDb(config.db);
    const quiet = createLogger({ debug() {}, info() {}, log() {}, warn() {}, error() {} });
    server = buildServer(config, db, await createBlobStore(config), quiet);
    probe.mockClear();
  });

  afterEach(async () => {
    probe.mockReset();
    await server.stop();
    await db.close();
    await new Promise((resolve) => holder.close(resolve));
  });

  it("retries with a freshly probed port", async () => {
    const { getFreeLoopbackPort: realProbe } = await vi.importActual<typeof import("../../src/rest/edge.js")>("../../src/rest/edge.js");
    // The test app probes its public port first; the internal port comes next.
    probe.mockImplementationOnce(realProbe).mockResolvedValueOnce(taken);
    const app = await bootTestApp();
    try {
      expect(probe).toHaveBeenCalledTimes(3);
      // Answered by fastmcp, through the edge: the proxy points at the port that bound.
      expect((await fetch(`${app.baseUrl}/health`)).status).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it("gives up after 5 attempts with the last error", async () => {
    probe.mockResolvedValue(taken);
    await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE", port: taken });
    expect(probe).toHaveBeenCalledTimes(5);
  });

  it("boots a test app on another public port when the probed one is taken", async () => {
    probe.mockResolvedValueOnce(taken);
    const app = await bootTestApp();
    try {
      expect(app.config.port).not.toBe(taken);
      expect((await fetch(`${app.baseUrl}/health`)).status).toBe(200);
    } finally {
      await app.stop();
    }
  });
});

describe("two starts handed the same port", () => {
  afterEach(() => {
    probe.mockReset();
  });

  it("only the one that loses the port retries", async () => {
    const port = await getFreeLoopbackPort();
    probe.mockResolvedValueOnce(port).mockResolvedValueOnce(port);
    const servers: Server[] = [];
    // Like fastmcp's listener: no error handler, and some work before listening.
    const listen = async (port: number) => {
      await setImmediate();
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
    };
    try {
      const bound = await Promise.all([startOnLoopbackPort(listen), startOnLoopbackPort(listen)]);
      expect(new Set(bound).size).toBe(2);
      expect(servers.filter((s) => s.listening)).toHaveLength(2);
      expect(servers.map((s) => s.listenerCount("error"))).toEqual(servers.map(() => 0));
    } finally {
      for (const server of servers) if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
  });
});
