/** How the MCP surface shows records that more than one tool returns. */
import type { ItemTypeWithProperties } from "../core/itemTypes.js";
import { parseConfig } from "../core/propertyConfig.js";

/** An item type with its properties, `config` left out where it declares nothing. */
export function itemTypeSummary(t: ItemTypeWithProperties) {
  return {
    id: t.id,
    name: t.name,
    properties: t.properties.map((p) => {
      const cfg = parseConfig(p.config);
      return {
        id: p.id,
        name: p.name,
        datatype: p.datatype,
        required: p.required === 1,
        multi: p.multi === 1,
        ...(Object.keys(cfg).length > 0 ? { config: cfg } : {}),
      };
    }),
  };
}
