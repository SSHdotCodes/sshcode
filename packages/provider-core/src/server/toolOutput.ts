/**
 * What a tool answered, once. MCP tools send one answer as JSON text and again as data; this keeps
 * the data when both say the same, for places that show the output to a model again.
 */
export function singleToolOutput(output: unknown): unknown {
  if (output === null || typeof output !== "object") return output;
  if (!("content" in output) || !("structuredContent" in output)) return output;
  const parts: ReadonlyArray<unknown> = Array.isArray(output.content)
    ? output.content
    : [output.content];
  const part = parts.length === 1 ? parts[0] : undefined;
  const text = part !== null && typeof part === "object" && "text" in part ? part.text : part;
  if (typeof text !== "string") return output;
  try {
    return text === JSON.stringify(output.structuredContent) ? output.structuredContent : output;
  } catch {
    return output;
  }
}
