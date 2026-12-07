/**
 * A server value as one line of terminal text. Names reach the operator's
 * terminal from outside (a provider sign-up, an app registering itself), so
 * control characters, escape sequences and newlines included, are replaced.
 */
export function printable(value: unknown): string {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, "\ufffd");
}

/** One value as shown to the operator: `-` when empty, JSON for an object. */
export function display(value: unknown): string {
  if (value === undefined || value === null || value === "") return "-";
  return printable(typeof value === "object" ? JSON.stringify(value) : value);
}

/** Minimal column formatter for list output. */
export function table(rows: Array<Record<string, unknown>>, columns: string[]): string {
  if (rows.length === 0) return "(none)";
  const cell = (row: Record<string, unknown>, col: string): string => {
    const value = col.split(".").reduce<unknown>((acc, part) => {
      return acc && typeof acc === "object" ? (acc as Record<string, unknown>)[part] : undefined;
    }, row);
    return display(value);
  };
  const header = columns.map((c) => c.toUpperCase());
  const body = rows.map((row) => columns.map((col) => cell(row, col)));
  const widths = columns.map((_, i) => Math.max(header[i]!.length, ...body.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(header), ...body.map(line)].join("\n");
}
