import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { outboxUploadPercent, reportOutboxUpload } from "./active-composer-uploads";

describe("outboxUploadPercent", () => {
  it("reports quantized upload percent and clears it without keeping family atoms alive", () => {
    const messageId = MessageId.make("upload-msg-1");
    const atom = outboxUploadPercent(messageId);
    expect(atom.keepAlive).toBe(false);
    expect(appAtomRegistry.get(atom)).toBeNull();
    reportOutboxUpload(messageId, 0.43);
    expect(appAtomRegistry.get(atom)).toBe(40);
    reportOutboxUpload(messageId, 1);
    expect(appAtomRegistry.get(atom)).toBe(99);
    reportOutboxUpload(messageId, null);
    expect(appAtomRegistry.get(atom)).toBeNull();
  });
});
