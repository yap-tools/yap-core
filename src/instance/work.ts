/**
 * Work folders for the files a command or the server needs on disk only while
 * it runs: the archive a backup writes before the sink takes it, the one a
 * restore downloads, the truncated migrations folder. They live in the
 * instance's own .yap/tmp/ rather than the OS temp dir, which may be far
 * smaller than the data.
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { stateDir, workDir } from "./layout.js";

const KINDS = ["backup", "restore", "migrate-to"] as const;
export type WorkKind = (typeof KINDS)[number];

const prefix = (kind: WorkKind): string => `yap-${kind}-`;

/** A folder this old was left by a run that never got to remove it. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface WorkFolder {
  path: string;
  /** Removes the folder and everything in it. */
  remove(): void;
}

function removeIfEmpty(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    // In use by another run, or already gone.
  }
}

/** Makes `path` unless it is there; says whether this call made it. */
function ensureDir(path: string, mode?: number): boolean {
  try {
    mkdirSync(path, { mode });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * A new, empty folder under <instance>/.yap/tmp/, readable by this user only.
 * Removing the last one removes tmp/ too, so a finished run as another user
 * (root, say) leaves nothing the server cannot write into.
 */
export function makeWorkFolder(instanceDir: string, kind: WorkKind): WorkFolder {
  const state = resolve(stateDir(instanceDir));
  const root = resolve(workDir(instanceDir));
  let madeState = false;
  for (let attempt = 1; ; attempt++) {
    try {
      madeState = ensureDir(state) || madeState;
      ensureDir(root, 0o700);
      const path = mkdtempSync(join(root, prefix(kind)));
      return {
        path,
        remove: () => {
          rmSync(path, { recursive: true, force: true });
          removeIfEmpty(root);
          if (madeState) removeIfEmpty(state);
        },
      };
    } catch (err) {
      // Another run removed an emptied folder between two of the steps above.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || attempt === 5) throw err;
    }
  }
}

/**
 * Removes the work folders crashed runs left behind. Only real folders with a
 * work folder's name are touched, and one that cannot be removed is left.
 */
export function removeStaleWorkFolders(instanceDir: string, now: number = Date.now()): void {
  const root = workDir(instanceDir);
  let names: string[];
  try {
    // A symlinked tmp/ is not swept: its owner could aim a root-run sweep anywhere.
    if (!lstatSync(root).isDirectory()) return;
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!KINDS.some((kind) => name.startsWith(prefix(kind)))) continue;
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory() && now - stat.mtimeMs > STALE_AFTER_MS) rmSync(path, { recursive: true, force: true });
    } catch {
      // Another user's leftover, or removed meanwhile: not worth failing a backup over.
    }
  }
}
