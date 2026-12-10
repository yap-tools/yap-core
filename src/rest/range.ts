/**
 * HTTP byte ranges for the download route (RFC 9110, section 14): decide from
 * the request's Range and If-Range headers whether to send the whole file,
 * one slice of it, or 416.
 *
 * Only a single range is served. A request for several ranges, or a Range
 * header that does not parse, gets the whole file: RFC 9110 lets a server
 * ignore Range, and it spares us multipart/byteranges.
 */

export type RangeDecision =
  | { kind: "full" }
  /** Inclusive byte offsets, already clamped to the file. */
  | { kind: "partial"; start: number; end: number }
  | { kind: "unsatisfiable" };

export interface RangeRequest {
  range: string | undefined;
  ifRange: string | undefined;
  size: number;
  /** The file's strong ETag, quotes included. */
  etag: string;
  lastModified: Date;
}

const FULL: RangeDecision = { kind: "full" };
const UNSATISFIABLE: RangeDecision = { kind: "unsatisfiable" };

export function decideRange(req: RangeRequest): RangeDecision {
  if (req.range === undefined) return FULL;
  // A stale If-Range means "the copy I hold has changed: send it all again".
  if (req.ifRange !== undefined && !ifRangeMatches(req.ifRange, req.etag, req.lastModified)) return FULL;

  // Strict grammar: whitespace only around the whole value, none inside.
  const match = /^bytes=(.*)$/i.exec(req.range.trim());
  if (!match) return FULL;
  const spec = match[1]!;
  if (spec.includes(",")) return FULL; // several ranges
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return FULL;
  const [, first, last] = parts as unknown as [string, string, string];
  const size = req.size;

  if (first === "") {
    // Suffix range: the last n bytes.
    if (last === "") return FULL;
    if (BigInt(last) === 0n || size === 0) return UNSATISFIABLE;
    const length = BigInt(last) >= BigInt(size) ? size : Number(last);
    return { kind: "partial", start: size - length, end: size - 1 };
  }

  // Compare as BigInt: offsets past 2^53 would round as numbers, and an
  // inverted range must stay recognisable however large its digits.
  const start = BigInt(first);
  if (last !== "" && BigInt(last) < start) return FULL; // invalid, so ignored
  if (start >= BigInt(size)) return UNSATISFIABLE; // includes every range on an empty file
  const end = last === "" || BigInt(last) >= BigInt(size) ? size - 1 : Number(last);
  return { kind: "partial", start: Number(start), end };
}

/**
 * If-Range holds either an entity tag or a date. An entity tag must match
 * strongly (a weak W/ tag never does); a date must be exactly the
 * Last-Modified value this route sends, as a client echoes it back.
 */
function ifRangeMatches(ifRange: string, etag: string, lastModified: Date): boolean {
  const value = ifRange.trim();
  if (value.startsWith('"') || value.startsWith("W/")) return value === etag;
  return value === lastModified.toUTCString();
}

/** The Content-Range header value for a decision that has one. */
export function contentRange(decision: RangeDecision, size: number): string | undefined {
  if (decision.kind === "partial") return `bytes ${decision.start}-${decision.end}/${size}`;
  if (decision.kind === "unsatisfiable") return `bytes */${size}`;
  return undefined;
}
