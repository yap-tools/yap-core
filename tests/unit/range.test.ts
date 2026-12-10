import { describe, expect, it } from "vitest";

import { contentRange, decideRange, type RangeRequest } from "../../src/rest/range.js";

const lastModified = new Date("2026-12-10T08:00:00.000Z");
const etag = '"f1-1000-1796889600000"';
const req = (range: string | undefined, extra: Partial<RangeRequest> = {}): RangeRequest => ({
  range,
  ifRange: undefined,
  size: 1000,
  etag,
  lastModified,
  ...extra,
});

describe("decideRange", () => {
  it("sends the whole file without a Range header", () => {
    expect(decideRange(req(undefined))).toEqual({ kind: "full" });
  });

  it("serves a closed range", () => {
    expect(decideRange(req("bytes=0-99"))).toEqual({ kind: "partial", start: 0, end: 99 });
    expect(decideRange(req("bytes=500-500"))).toEqual({ kind: "partial", start: 500, end: 500 });
  });

  it("serves an open-ended range to the last byte", () => {
    expect(decideRange(req("bytes=100-"))).toEqual({ kind: "partial", start: 100, end: 999 });
  });

  it("serves a suffix range, and the whole file when the suffix is longer", () => {
    expect(decideRange(req("bytes=-50"))).toEqual({ kind: "partial", start: 950, end: 999 });
    expect(decideRange(req("bytes=-5000"))).toEqual({ kind: "partial", start: 0, end: 999 });
  });

  it("clamps an end past the last byte", () => {
    expect(decideRange(req("bytes=900-5000"))).toEqual({ kind: "partial", start: 900, end: 999 });
  });

  it("tolerates case in the unit and whitespace around the value, not inside it", () => {
    expect(decideRange(req(" Bytes=10-19 "))).toEqual({ kind: "partial", start: 10, end: 19 });
    expect(decideRange(req("bytes = 10-19"))).toEqual({ kind: "full" });
    expect(decideRange(req("bytes=10 - 19"))).toEqual({ kind: "full" });
  });

  it("compares offsets past 2^53 without rounding", () => {
    expect(decideRange(req("bytes=9007199254740993-9007199254740992"))).toEqual({ kind: "full" });
    expect(decideRange(req("bytes=9007199254740993-"))).toEqual({ kind: "unsatisfiable" });
    expect(decideRange(req("bytes=0-99999999999999999999999"))).toEqual({ kind: "partial", start: 0, end: 999 });
    expect(decideRange(req("bytes=-99999999999999999999999"))).toEqual({ kind: "partial", start: 0, end: 999 });
  });

  it("refuses a start at or past the end, a zero suffix, and any range on an empty file", () => {
    expect(decideRange(req("bytes=1000-"))).toEqual({ kind: "unsatisfiable" });
    expect(decideRange(req("bytes=2000-3000"))).toEqual({ kind: "unsatisfiable" });
    expect(decideRange(req("bytes=-0"))).toEqual({ kind: "unsatisfiable" });
    expect(decideRange(req("bytes=0-", { size: 0 }))).toEqual({ kind: "unsatisfiable" });
    expect(decideRange(req("bytes=-10", { size: 0 }))).toEqual({ kind: "unsatisfiable" });
  });

  it("ignores a malformed Range and sends the whole file", () => {
    for (const bad of ["bytes=", "bytes=-", "bytes=a-b", "bytes=10-5", "items=0-10", "0-10", "bytes=1.5-2", "bytes=--1"]) {
      expect(decideRange(req(bad)), bad).toEqual({ kind: "full" });
    }
  });

  it("ignores a request for several ranges", () => {
    expect(decideRange(req("bytes=0-10,20-30"))).toEqual({ kind: "full" });
    expect(decideRange(req("bytes=0-10, -5"))).toEqual({ kind: "full" });
  });

  it("honours If-Range when it holds the current ETag", () => {
    expect(decideRange(req("bytes=0-9", { ifRange: etag }))).toEqual({ kind: "partial", start: 0, end: 9 });
  });

  it("sends the whole file when If-Range holds another or a weak ETag", () => {
    expect(decideRange(req("bytes=0-9", { ifRange: '"f1-999-1"' }))).toEqual({ kind: "full" });
    expect(decideRange(req("bytes=0-9", { ifRange: `W/${etag}` }))).toEqual({ kind: "full" });
  });

  it("honours If-Range with the Last-Modified date, and not with any other", () => {
    expect(decideRange(req("bytes=0-9", { ifRange: lastModified.toUTCString() }))).toEqual({
      kind: "partial",
      start: 0,
      end: 9,
    });
    expect(decideRange(req("bytes=0-9", { ifRange: "Tue, 01 Dec 2026 08:00:00 GMT" }))).toEqual({ kind: "full" });
    expect(decideRange(req("bytes=0-9", { ifRange: "not a date" }))).toEqual({ kind: "full" });
    // Same instant, but not the HTTP-date this route sends.
    expect(decideRange(req("bytes=0-9", { ifRange: "2026-12-10T08:00:00.900Z" }))).toEqual({ kind: "full" });
  });

  it("checks If-Range only when there is a Range", () => {
    expect(decideRange(req(undefined, { ifRange: '"stale"' }))).toEqual({ kind: "full" });
  });
});

describe("contentRange", () => {
  it("names the slice, or the size alone for 416", () => {
    expect(contentRange({ kind: "partial", start: 0, end: 99 }, 1000)).toBe("bytes 0-99/1000");
    expect(contentRange({ kind: "unsatisfiable" }, 1000)).toBe("bytes */1000");
    expect(contentRange({ kind: "full" }, 1000)).toBeUndefined();
  });
});
