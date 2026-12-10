/**
 * A second process for the event-feed tests, sharing the test's Postgres
 * database through a connection of its own, as a second Yap process would.
 *
 *   tsx writer.ts <pg url> doc <user id> <bundle id> <doc name>
 *     writes one bundle doc and prints its id.
 *   tsx writer.ts <pg url> revoke <user id> <bundle id> <grant id>
 *     deletes one bundle grant. It runs an EventHub as a server process
 *     does, which passes the grant change on to the other processes.
 */
import { createDoc } from "../../../src/core/bundleDocs.js";
import { bundleGrantTarget } from "../../../src/core/bundles.js";
import { EventHub } from "../../../src/core/eventFeed.js";
import { runWithOrigin } from "../../../src/core/events.js";
import { deleteGrant } from "../../../src/core/grants.js";
import { createDb } from "../../../src/db/index.js";
import { createLogger } from "../../../src/logger.js";

const [url, mode, userId, bundleId, arg] = process.argv.slice(2);
if (!url || !mode || !userId || !bundleId || !arg) throw new Error("usage: writer.ts <pg url> doc|revoke <user id> <bundle id> <name or grant id>");
const db = await createDb({ dialect: "pg", url });
const hub = new EventHub(db, createLogger());
try {
  await runWithOrigin({ source: "rest", actorUserId: userId }, async () => {
    if (mode === "doc") {
      process.stdout.write((await createDoc(db, userId, bundleId, { name: arg })).id);
    } else {
      await deleteGrant(db, userId, await bundleGrantTarget(db, bundleId), arg);
      // The hub's NOTIFY goes out on its own; give it time before the pool closes.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  });
} finally {
  hub.close();
  await db.close();
}
