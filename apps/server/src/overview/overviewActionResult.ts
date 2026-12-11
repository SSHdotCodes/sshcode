import { OverviewActionOffer } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeOfferResult = Schema.decodeUnknownOption(Schema.Struct({ offer: OverviewActionOffer }));

/** Claude can report the MCP result as structured data or a JSON text block. */
export function overviewOfferFromToolResult(output: unknown): OverviewActionOffer | undefined {
  const direct = Option.getOrUndefined(decodeOfferResult(output));
  if (direct) return direct.offer;
  const blocks = Array.isArray(output) ? output : [output];
  for (const block of blocks) {
    const text: unknown =
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      block.type === "text" &&
      "text" in block
        ? block.text
        : block;
    if (typeof text !== "string") continue;
    try {
      const result = Option.getOrUndefined(decodeOfferResult(JSON.parse(text)));
      if (result) return result.offer;
    } catch {
      continue;
    }
  }
  return undefined;
}
