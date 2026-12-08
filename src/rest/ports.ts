/**
 * Starting listeners whose port has to be chosen before they bind. A probed
 * port is only free at the moment of the probe: any socket, an outgoing
 * connection's included, can take it before the listener does.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ListenOptions, Server } from "node:net";

import { getFreeLoopbackPort } from "./edge.js";

const ATTEMPTS = 5;
const LISTEN_CHANNEL = "tracing:net.server.listen:asyncStart";
/** Tells one start's listen calls from another's: the channel is process-wide. */
const starting = new AsyncLocalStorage<symbol>();

/** Runs `attempt` again while it fails with EADDRINUSE, up to {@link ATTEMPTS} times, then throws the last error. */
export async function retryOnPortInUse<T>(attempt: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      if (n >= ATTEMPTS || (err as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") throw err;
    }
  }
}

/**
 * Runs `start`, rejecting if the listener it opens on `port` fails to bind.
 * fastmcp's listener has no error handler, so a bind error there is an uncaught
 * exception and `start()` never settles. Node's listen channel (22.3 and later)
 * hands over the server before it binds, which is where the handler goes on.
 */
async function startListening(port: number, start: (port: number) => Promise<void>): Promise<void> {
  let server: Server | undefined;
  let fail: (err: Error) => void;
  const own = Symbol();
  const onListen = (message: unknown) => {
    const listen = message as { server: Server; options: ListenOptions };
    if (starting.getStore() !== own || listen.options.port !== port) return;
    server = listen.server;
    server.once("error", fail);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      fail = reject;
      subscribe(LISTEN_CHANNEL, onListen);
      starting.run(own, () => start(port)).then(resolve, reject);
    });
  } finally {
    unsubscribe(LISTEN_CHANNEL, onListen);
    server?.off("error", fail!);
  }
}

/** Starts a listener that takes a fixed port on a free loopback port, and returns the port it bound. */
export async function startOnLoopbackPort(start: (port: number) => Promise<void>): Promise<number> {
  return retryOnPortInUse(async () => {
    const port = await getFreeLoopbackPort();
    await startListening(port, start);
    return port;
  });
}
