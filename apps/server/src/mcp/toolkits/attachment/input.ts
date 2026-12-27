import { AgentChatFileAttachment, ChatImageAttachment } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Screenshot provenance is app-owned. Existing attachments recover it from stored
// metadata; exposing its recursive accessibility tree breaks model tool schemas.
// Full-size originals and question draft IDs also belong to the composer.
export const McpAttachmentInput = Schema.Union([
  ChatImageAttachment.mapFields(
    Struct.omit(["source", "original", "sentSize", "draftAttachmentId"]),
  ),
  AgentChatFileAttachment,
]);
