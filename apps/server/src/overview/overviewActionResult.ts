import { OverviewActionOffer } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeOfferResult = Schema.decodeUnknownOption(Schema.Struct({ offer: OverviewActionOffer }));

/**
 * Claude Code reports an MCP result as `{ content, structuredContent }`; without its own record
 * of the result there are only the text blocks the model read.
 */
export function overviewOfferFromToolResult(output: unknown): OverviewActionOffer | undefined {
  const reported = typeof output === "object" && output !== null ? output : {};
  const structured = "structuredContent" in reported ? reported.structuredContent : output;
  const direct = Option.getOrUndefined(decodeOfferResult(structured));
  if (direct) return direct.offer;
  const content = "content" in reported ? reported.content : output;
  const blocks = Array.isArray(content) ? content : [content];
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
