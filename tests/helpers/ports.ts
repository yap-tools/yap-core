/** Loopback ports for tests. */
import type { AddressInfo, Server } from "node:net";

import { getFreeLoopbackPort } from "../../src/rest/edge.js";

/** Listens on a port the OS picks and returns it. Use this for any server the test process runs itself. */
export async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

/**
 * A port that was free a moment ago and nothing holds: another socket can take
 * it at any time. Only for handing to a child process, or for an address that
 * is meant to refuse connections.
 */
export const getFreePort = getFreeLoopbackPort;
