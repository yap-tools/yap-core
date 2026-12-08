/**
 * `yap self-update`: replaces this CLI with the newest build of the source it
 * tracks (the latest release, a pinned release, or the edge build of main;
 * see CliSource in instance/version.ts), or switches it to another source.
 *
 * It installs into the prefix it runs from: an npm global install keeps the
 * package at `<prefix>/lib/node_modules/yap-cli`, which is where install.sh
 * puts it. It runs the same `npm install -g --prefix <prefix> <yap-cli.tgz URL>`
 * install.sh does, then records the source in the new package's build info.
 * A prefix this user cannot write is refused before anything changes, with
 * the command to run instead.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { CliError, usageError } from "../instance/errors.js";
import {
  describeCliSource,
  displayVersion,
  ownPackageRoot,
  readBuildInfo,
  readCliSource,
  recordCliSource,
  RELEASE_TAG,
  type CliSource,
} from "../instance/version.js";
import { emit, print, say } from "./output.js";
import { newestBuild, releasesUrl, tarballUrl } from "./releases.js";

/** How long the lookup of the newest build may take when the operator asked for it. */
const SELF_UPDATE_LOOKUP_MS = 15_000;

export const REF_REFUSED =
  "only main has a rolling CLI build: `--ref main` (or `--edge`) tracks it; other branches have none";

/** The source the flags ask for, or undefined to stay on the current one. */
export function requestedSource(argv: string[]): CliSource | undefined {
  const { values } = parseArgs({
    args: argv,
    options: {
      edge: { type: "boolean" },
      release: { type: "boolean" },
      ref: { type: "string" },
      version: { type: "string" },
    },
  });
  const chosen = [values.edge, values.release, values.ref, values.version].filter((v) => v !== undefined);
  if (chosen.length > 1) throw usageError("give one of --edge, --ref main, --release, --version vX.Y.Z");
  if (values.ref !== undefined && values.ref !== "main") throw usageError(REF_REFUSED);
  if (values.edge || values.ref !== undefined) return { kind: "edge" };
  if (values.release) return { kind: "release" };
  if (values.version !== undefined) {
    const tag = values.version.startsWith("v") ? values.version : `v${values.version}`;
    if (!RELEASE_TAG.test(tag)) throw usageError(`--version takes a release like v0.9.1, got ${JSON.stringify(values.version)}`);
    return { kind: "release", version: tag };
  }
  return undefined;
}

function sameSource(a: CliSource, b: CliSource): boolean {
  return describeCliSource(a) === describeCliSource(b);
}

/**
 * The npm prefix a CLI package lives under (`<prefix>/lib/node_modules/yap-cli`),
 * or a CliError when it is not an npm global install (a repo checkout).
 */
export function installPrefix(packageRoot: string): string {
  const modules = dirname(packageRoot);
  const lib = dirname(modules);
  if (basename(packageRoot) !== "yap-cli" || basename(modules) !== "node_modules" || basename(lib) !== "lib") {
    throw new CliError(
      `this yap runs from ${packageRoot}, not from an installed yap-cli (<prefix>/lib/node_modules/yap-cli): ` +
        "self-update only replaces an installed CLI; install one with install.sh",
    );
  }
  return dirname(lib);
}

/**
 * The folders a global install writes, the package itself among them; true
 * when this user can write them all (or create the ones not there yet).
 */
function canWrite(prefix: string, packageRoot: string): boolean {
  const dirs = [join(prefix, "lib", "node_modules"), join(prefix, "bin"), packageRoot, join(packageRoot, "dist")];
  for (const dir of dirs) {
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return false;
      // A folder that does not exist yet is made by npm: its parent must be writable.
      try {
        accessSync(dirname(dir), constants.W_OK | constants.X_OK);
      } catch {
        return false;
      }
    }
  }
  return true;
}

function npmInstall(prefix: string, url: string): Promise<void> {
  // The flags install.sh uses.
  const args = ["install", "-g", "--prefix", prefix, "--no-fund", "--no-audit", "--no-update-notifier", "--loglevel=error", url];
  return new Promise((resolvePromise, reject) => {
    // npm's summary is dropped, as install.sh drops it; its errors reach stderr.
    const child = spawn("npm", args, { stdio: ["ignore", "ignore", "inherit"] });
    child.on("error", (err) => reject(new CliError(`could not run npm: ${err.message}`)));
    child.on("exit", (code) =>
      code === 0 ? resolvePromise() : reject(new CliError(`npm could not install ${url} (exit ${code}; its error is above)`)),
    );
  });
}

export interface SelfUpdateOptions {
  /** The installed CLI package to replace; this one by default. */
  packageRoot?: string;
  /** The releases root; `releasesUrl()` by default. */
  releases?: string;
  timeoutMs?: number;
}

export async function cmdSelfUpdate(argv: string[], opts: SelfUpdateOptions = {}): Promise<void> {
  const requested = requestedSource(argv);
  const root = opts.packageRoot ?? ownPackageRoot();
  const prefix = installPrefix(root);
  const before = readBuildInfo(root);
  const current = readCliSource(root);
  const source = requested ?? current;
  const base = opts.releases ?? releasesUrl();

  say(`looking up the newest yap (${describeCliSource(source)})…`);
  const newest = await newestBuild(source, base, opts.timeoutMs ?? SELF_UPDATE_LOOKUP_MS);
  const was = displayVersion(before);
  const result = (after: typeof before, changed: boolean) => ({
    from: before.version,
    fromCommit: before.commit,
    to: after.version,
    toCommit: after.commit,
    source,
    changed,
  });

  if (sameSource(source, current) && newest.version === before.version && newest.commit === before.commit) {
    print(`yap ${was} is the newest ${describeCliSource(source)}: nothing to do`);
    emit(result(before, false));
    return;
  }

  if (!canWrite(prefix, root)) {
    // By its full path: sudo's PATH may find another yap, or none.
    const again = [`sudo ${join(prefix, "bin", "yap")} self-update`, ...argv].join(" ");
    throw new CliError(`cannot write to ${prefix}, where this yap is installed: run \`${again}\` (nothing was changed)`, "failed", {
      prefix,
      command: again,
    });
  }

  const url = tarballUrl(base, newest);
  say(`installing ${url}…`);
  await npmInstall(prefix, url);
  // The package records how it was built; what it tracks is the operator's choice.
  try {
    recordCliSource(root, source);
  } catch (err) {
    throw new CliError(
      `installed, but could not record that it tracks the ${describeCliSource(source)} (${(err as Error).message})`,
    );
  }
  const after = readBuildInfo(root);
  print(`yap ${was} → ${displayVersion(after)}`);
  if (!sameSource(source, current)) print(`now tracking the ${describeCliSource(source)}`);
  emit(result(after, true));
}
