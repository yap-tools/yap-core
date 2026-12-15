/**
 * Write receipts for the MCP surface. A successful MCP write answers with a
 * short receipt (ids and timestamps) instead of the stored record: the caller
 * just sent the values, so echoing them back only spends tokens. A caller that
 * wants the stored record passes `return: "full"`, or reads it afterwards with
 * get_items / get_doc / get_user_doc.
 *
 * This is the MCP transport's choice only. The core keeps returning full
 * records, and REST and the service drivers pass them through unchanged.
 */
import { YapError } from "../core/errors.js";

export type ReturnMode = "ref" | "full";

/** The sentences the write tools' descriptions end with: what comes back, and how to get the stored record instead. */
export const ITEMS_CREATED_RETURNS =
  'Returns {created: [{id, createdAt}]}, one per item in input order; pass return: "full" for the stored items instead (or read them with get_items).';
export const ITEMS_UPDATED_RETURNS =
  'Returns {updated: [{id, updatedAt}]}; pass return: "full" for the stored items instead (or read them with get_items).';
export const docReturns = (reader: string) =>
  `Returns {id, name, updatedAt, length} (length: the content's character count, in Unicode code points); pass return: "full" for the stored doc, content included (or read it with ${reader}).`;

/**
 * Reads a write tool's `return` param — checked before the write, so a bad
 * value writes nothing. Absent or null means "ref", as null means "not given"
 * for every optional call param; anything but the two values is refused.
 */
export function parseReturnMode(value: unknown): ReturnMode {
  if (value === undefined || value === null) return "ref";
  if (value === "ref" || value === "full") return value;
  throw new YapError("invalid_request", `return must be "ref" or "full" (got ${JSON.stringify(value)})`);
}

interface Stamped {
  id: string;
  createdAt: string;
  updatedAt: string;
}

/** `create_items` receipt: one entry per item, in input order. */
export const createdReceipt = (items: Stamped[]) => ({
  created: items.map(({ id, createdAt }) => ({ id, createdAt })),
});

/** `update_items` receipt: one entry per updated item, in input order. */
export const updatedReceipt = (items: Stamped[]) => ({
  updated: items.map(({ id, updatedAt }) => ({ id, updatedAt })),
});

/**
 * A string's length in Unicode code points — what most languages call its
 * characters (Python's len), so an emoji counts once rather than as the two
 * UTF-16 units JavaScript's `.length` sees.
 */
function codePointLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** Doc receipt (bundle and user docs alike). `length` is the content's character count, so a patch can be sanity-checked without the text. */
export const docReceipt = (doc: { id: string; name: string; updatedAt: string; content: string }) => ({
  id: doc.id,
  name: doc.name,
  updatedAt: doc.updatedAt,
  length: codePointLength(doc.content),
});
