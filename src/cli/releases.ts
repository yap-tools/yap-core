/**
 * Where CLI builds are published, and how the newest one for a source is
 * found. Releases are GitHub releases carrying yap-cli.tgz; `edge` is a
 * prerelease that CI moves to every push to main, carrying yap-cli.tgz and
 * yap-cli.json (`{version, commit}`, the build it holds). The newest release
 * is read from where `releases/latest` redirects (`…/tag/vX.Y.Z`), which needs
 * no API call and no token.
 *
 * `YAP_RELEASES_URL` points all of it at another releases root of the same
 * shape (a mirror, or a local server in tests).
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { CliError } from "../instance/errors.js";
import { compareVersions, RELEASE_TAG, type CliSource } from "../instance/version.js";

export const DEFAULT_RELEASES = "https://github.com/yap-tools/yap-core/releases";

/** The tag CI moves to the tip of main. */
export const EDGE_TAG = "edge";

/**
 * The releases root. What it serves is installed as the `yap` command, so it
 * must be https; plain http is accepted only on this machine (loopback).
 */
export function releasesUrl(env: NodeJS.ProcessEnv = process.env): string {
  const base = (env.YAP_RELEASES_URL || DEFAULT_RELEASES).replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new CliError(`YAP_RELEASES_URL is not a URL: ${base}`, "usage");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new CliError(`YAP_RELEASES_URL must be https (http only on localhost): ${base}`, "usage");
  }
  return base;
}

/** The newest CLI build of a source: its version, and its commit for an edge build. */
export interface PublishedBuild {
  version: string;
  commit: string | null;
  /** The release tag its yap-cli.tgz is under (`vX.Y.Z` or `edge`). */
  tag: string;
}

/** The yap-cli.tgz of a published build. */
export function tarballUrl(base: string, build: PublishedBuild): string {
  return `${base}/download/${build.tag}/yap-cli.tgz`;
}

async function get(url: string, timeoutMs: number, redirect: "manual" | "follow"): Promise<Response> {
  try {
    return await fetch(url, { redirect, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const e = err as Error;
    const why = e.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000}s` : (e.cause as Error | undefined)?.message ?? e.message;
    throw new CliError(`could not reach ${url}: ${why}`, "unreachable");
  }
}

/** The latest release, from the tag `releases/latest` redirects to. */
async function latestRelease(base: string, timeoutMs: number): Promise<PublishedBuild> {
  const url = `${base}/latest`;
  const res = await get(url, timeoutMs, "manual");
  const tag = /\/tag\/([^/?#]+)$/.exec(res.headers.get("location") ?? "")?.[1];
  if (res.status < 300 || res.status >= 400 || !tag || !RELEASE_TAG.test(tag)) {
    throw new CliError(`${url} did not point at a release (HTTP ${res.status})`, "unreachable");
  }
  return { version: tag.slice(1), commit: null, tag };
}

/** The build the edge prerelease holds, from its yap-cli.json. */
async function edgeBuild(base: string, timeoutMs: number): Promise<PublishedBuild> {
  const url = `${base}/download/${EDGE_TAG}/yap-cli.json`;
  const res = await get(url, timeoutMs, "follow");
  if (!res.ok) throw new CliError(`${url} answered HTTP ${res.status}`, "unreachable");
  let body: { version?: unknown; commit?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new CliError(`${url} is not JSON`, "unreachable");
  }
  if (typeof body?.version !== "string" || compareVersions(body.version, body.version) === null) {
    throw new CliError(`${url} names no version`, "unreachable");
  }
  const commit = typeof body.commit === "string" && /^[0-9a-f]{4,40}$/.test(body.commit) ? body.commit : null;
  return { version: body.version, commit, tag: EDGE_TAG };
}

/**
 * The newest build of a source. A pinned release is its own newest and needs
 * no lookup. Throws a CliError when the releases cannot be read.
 */
export async function newestBuild(source: CliSource, base: string, timeoutMs: number): Promise<PublishedBuild> {
  if (source.kind === "edge") return edgeBuild(base, timeoutMs);
  if (source.version) return { version: source.version.slice(1), commit: null, tag: source.version };
  return latestRelease(base, timeoutMs);
}
