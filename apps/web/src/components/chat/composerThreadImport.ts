import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";

export function remainingComposerAttachmentSlots(
  attachmentCount: number,
  pendingThreadImports: number,
) {
  return Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - attachmentCount - pendingThreadImports);
}

export function reserveAttachmentSlots(
  pendingImports: Map<string, number>,
  targetKey: string,
  count: number,
) {
  pendingImports.set(targetKey, (pendingImports.get(targetKey) ?? 0) + count);
  let reserved = true;
  return () => {
    if (!reserved) return;
    reserved = false;
    const remaining = (pendingImports.get(targetKey) ?? 0) - count;
    if (remaining > 0) pendingImports.set(targetKey, remaining);
    else pendingImports.delete(targetKey);
  };
}

export async function importComposerThreadAttachment(input: {
  readonly targetKey: string;
  readonly pendingImports: Map<string, number>;
  readonly countReservedAttachments: () => number;
  readonly load: () => Promise<File>;
  readonly isActive: () => boolean;
  readonly attach: (file: File) => Promise<boolean>;
  readonly onLimitReached: () => void;
}): Promise<void> {
  if (input.countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    input.onLimitReached();
    return;
  }
  const release = reserveAttachmentSlots(input.pendingImports, input.targetKey, 1);
  try {
    const file = await input.load();
    if (!input.isActive()) return;
    release();
    await input.attach(file);
  } finally {
    release();
  }
}
