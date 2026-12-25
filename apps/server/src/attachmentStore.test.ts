// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  attachmentFileExtension,
  chatAttachmentStableKey,
  classifyAttachmentStoreRelativeSegments,
  createAttachmentId,
  createDeterministicAttachmentId,
  createPendingAttachmentId,
  parseAttachmentFileThreadSegment,
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  planAttachmentClaim,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentOriginalPathById,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
  threadHtmlRenderAttachmentIds,
  threadQuestionImageAttachmentIds,
} from "./attachmentStore.ts";

describe("attachmentStore", () => {
  it("derives stable attachment ids for idempotent message retries", () => {
    const first = createDeterministicAttachmentId("thread-1", "message-1:0");
    const retry = createDeterministicAttachmentId("thread-1", "message-1:0");
    const next = createDeterministicAttachmentId("thread-1", "message-1:1");

    expect(first).toBe(retry);
    expect(next).not.toBe(first);
    expect(first && parseThreadSegmentFromAttachmentId(first)).toBe("thread-1");
  });

  it("gives a queued edit's new image its own id instead of an earlier image's", () => {
    const imageA = new Uint8Array([1, 2, 3]);
    const imageB = new Uint8Array([4, 5, 6]);
    const sent = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const retried = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    // Editing the queued message keeps its id, and the new upload is first in its batch.
    const edited = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageB),
    );

    expect(retried).toBe(sent);
    expect(edited).not.toBe(sent);
  });

  it("keeps deterministic ids distinct when sanitized thread segments collide", () => {
    const dotted = createDeterministicAttachmentId("thread.a", "message-1:0");
    const dashed = createDeterministicAttachmentId("thread-a", "message-1:0");

    expect(dotted).toBeTruthy();
    expect(dashed).toBeTruthy();
    expect(dotted).not.toBe(dashed);
    expect(dotted && parseThreadSegmentFromAttachmentId(dotted)).toBe("thread-a");
    expect(dashed && parseThreadSegmentFromAttachmentId(dashed)).toBe("thread-a");
  });

  it("sanitizes thread ids when creating attachment ids", () => {
    const attachmentId = createAttachmentId("thread.folder/unsafe space");
    expect(attachmentId).toBeTruthy();
    if (!attachmentId) {
      return;
    }

    const threadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
    expect(threadSegment).toBeTruthy();
    expect(threadSegment).toMatch(/^[a-z0-9_-]+$/i);
    expect(threadSegment).not.toContain(".");
    expect(threadSegment).not.toContain("%");
    expect(threadSegment).not.toContain("/");
  });

  it("parses exact thread segments from attachment ids without prefix collisions", () => {
    const fooId = "foo-00000000-0000-4000-8000-000000000001";
    const fooBarId = "foo-bar-00000000-0000-4000-8000-000000000002";

    expect(parseThreadSegmentFromAttachmentId(fooId)).toBe("foo");
    expect(parseThreadSegmentFromAttachmentId(fooBarId)).toBe("foo-bar");
  });

  it("normalizes created thread segments to lowercase", () => {
    const attachmentId = createAttachmentId("Thread.Foo");
    expect(attachmentId).toBeTruthy();
    if (!attachmentId) {
      return;
    }
    expect(parseThreadSegmentFromAttachmentId(attachmentId)).toBe("thread-foo");
  });

  it("reserves the pending attachment segment", () => {
    const pendingId = createPendingAttachmentId();
    expect(parseThreadSegmentFromAttachmentId(pendingId)).toBe("pending");
    expect(parseAttachmentUuid(pendingId)).toMatch(/^[a-f0-9-]{36}$/);
    expect(parseThreadSegmentFromAttachmentId(createAttachmentId("pending")!)).toBe("_pending");
    expect(parseThreadSegmentFromAttachmentId(createAttachmentId("pending_thread")!)).toBe(
      "pending_thread",
    );
  });

  it("preserves safe file extensions in attachment ids and paths", () => {
    const attachmentId = createPendingAttachmentId(".PDF");

    expect(parseThreadSegmentFromAttachmentId(attachmentId)).toBe("pending");
    expect(parseAttachmentUuid(attachmentId)).toMatch(/^[a-f0-9-]{36}$/);
    expect(parseAttachmentFileExtension(attachmentId)).toBe("pdf");
    expect(attachmentFileExtension("report.PDF")).toBe(".pdf");
    expect(attachmentFileExtension("report")).toBe(".bin");
    expect(attachmentFileExtension("report.extensiontoolong")).toBe(".bin");
    // ".part" is the in-flight upload suffix; storing it would make the file
    // look like a stale partial to the sweep.
    expect(attachmentFileExtension("archive.part")).toBe(".bin");
    expect(createAttachmentId("x".repeat(80), ".abcdefghij")?.length).toBeLessThanOrEqual(128);
  });

  it("resolves attachment path by id using the extension that exists on disk", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-store-"),
    );
    try {
      const attachmentId = "thread-1-attachment";
      const pngPath = NodePath.join(attachmentsDir, `${attachmentId}.png`);
      NodeFS.writeFileSync(pngPath, Buffer.from("hello"));

      const resolved = resolveAttachmentPathById({
        attachmentsDir,
        attachmentId,
      });
      expect(resolved).toBe(pngPath);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("returns null when no attachment file exists for the id", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-store-"),
    );
    try {
      const resolved = resolveAttachmentPathById({
        attachmentsDir,
        attachmentId: "thread-1-missing",
      });
      expect(resolved).toBeNull();
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("resolves generic attachments without scanning the attachment directory", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-file-attachment-"),
    );
    try {
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000001-zip";
      const archivePath = NodePath.join(attachmentsDir, `${attachmentId}.zip`);
      NodeFS.writeFileSync(archivePath, Buffer.from("archive"));

      expect(resolveAttachmentPathById({ attachmentsDir, attachmentId })).toBe(archivePath);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("finds a picture whose id says jpeg while its file is a .jpg", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-jpeg-attachment-"),
    );
    try {
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000001-jpeg";
      const picturePath = NodePath.join(attachmentsDir, `${attachmentId}.jpg`);
      NodeFS.writeFileSync(picturePath, "pixels");

      expect(resolveAttachmentPathById({ attachmentsDir, attachmentId })).toBe(picturePath);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("plans pending attachment claims with direct filename lookups", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-claim-"),
    );
    try {
      const uuid = "00000000-0000-4000-8000-000000000001";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));

      const claim = planAttachmentClaim({
        attachmentsDir,
        threadId: "thread-1",
        attachmentId: `pending-${uuid}`,
      });
      expect(claim).toMatchObject({
        ok: true,
        currentPath: pendingPath,
      });
      if (!claim.ok) {
        return;
      }
      expect(parseThreadSegmentFromAttachmentId(claim.finalId)).toBe("thread-1");
      expect(parseAttachmentUuid(claim.finalId)).not.toBe(uuid);
      expect(claim.finalPath).toBe(NodePath.join(attachmentsDir, `${claim.finalId}.png`));
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("keeps provider path resolution on the sent copy when an original exists", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-original-"),
    );
    try {
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000005";
      const sentPath = NodePath.join(attachmentsDir, `${attachmentId}.png`);
      const originalPath = NodePath.join(attachmentsDir, `${attachmentId}.original.png`);
      NodeFS.writeFileSync(sentPath, "sent");
      NodeFS.writeFileSync(originalPath, "original");
      const attachment = {
        type: "image" as const,
        id: attachmentId,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        original: {
          name: "photo.png",
          mimeType: "image/png" as const,
          sizeBytes: 8,
          width: 4032,
          height: 3024,
        },
      };

      expect(resolveAttachmentPath({ attachmentsDir, attachment })).toBe(sentPath);
      expect(resolveAttachmentOriginalPathById({ attachmentsDir, attachmentId })).toBe(
        originalPath,
      );
      expect(
        resolveAttachmentOriginalPathById({ attachmentsDir, attachmentId: "../escape" }),
      ).toBeNull();

      const heicId = "thread-1-00000000-0000-4000-8000-000000000006";
      const heicPath = NodePath.join(attachmentsDir, `${heicId}.original.heic`);
      NodeFS.writeFileSync(heicPath, "original");
      expect(resolveAttachmentOriginalPathById({ attachmentsDir, attachmentId: heicId })).toBe(
        heicPath,
      );
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("plans and sweeps original sidecars with their pending attachment", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-original-sweep-"),
    );
    try {
      const uuid = "00000000-0000-4000-8000-000000000006";
      const pendingId = `pending-${uuid}`;
      const pendingPath = NodePath.join(attachmentsDir, `${pendingId}.png`);
      const originalPath = NodePath.join(attachmentsDir, `${pendingId}.original.png`);
      NodeFS.writeFileSync(pendingPath, "sent");
      NodeFS.writeFileSync(originalPath, "original");

      const claim = planAttachmentClaim({
        attachmentsDir,
        threadId: "thread-1",
        attachmentId: pendingId,
      });
      expect(claim).toMatchObject({ ok: true, currentOriginalPath: originalPath });
      if (!claim.ok) return;
      expect(claim.finalOriginalPath).toBe(
        NodePath.join(attachmentsDir, `${claim.finalId}.original.png`),
      );

      NodeFS.utimesSync(pendingPath, 0, 0);
      NodeFS.utimesSync(originalPath, 0, 0);
      expect(
        sweepStalePendingAttachments({ attachmentsDir, nowMs: 2 * 24 * 60 * 60 * 1000 }),
      ).toEqual({ deleted: 2 });
      expect(NodeFS.existsSync(originalPath)).toBe(false);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("rejects thread-owned attachments even when thread segments collide", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-ownership-"),
    );
    try {
      const attachmentId = "a-b-00000000-0000-4000-8000-000000000003";
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${attachmentId}.png`), "pixels");

      expect(planAttachmentClaim({ attachmentsDir, threadId: "a b", attachmentId })).toEqual({
        ok: false,
        reason: "attachment must be a pending upload",
      });
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("removes expired pending and partial files without touching thread attachments", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-sweep-"),
    );
    try {
      const now = 1_800_000_000_000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      const pendingFilePath = NodePath.join(attachmentsDir, `pending-${uuid}-pdf.pdf`);
      const threadPath = NodePath.join(attachmentsDir, `thread-1-${uuid}.png`);
      const partialPath = NodePath.join(attachmentsDir, `${uuid}.part`);
      for (const filePath of [pendingPath, pendingFilePath, threadPath, partialPath]) {
        NodeFS.writeFileSync(filePath, Buffer.from("pixels"));
        NodeFS.utimesSync(filePath, oldTimeSeconds, oldTimeSeconds);
      }

      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: now })).toEqual({ deleted: 3 });
      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(pendingFilePath)).toBe(false);
      expect(NodeFS.existsSync(partialPath)).toBe(false);
      expect(NodeFS.existsSync(threadPath)).toBe(true);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});

describe("threadHtmlRenderAttachmentIds", () => {
  it("returns pages this thread published and skips other threads' and failed calls", () => {
    const own = createAttachmentId("thread-a", "html")!;
    const other = createAttachmentId("thread-b", "html")!;
    const render = (attachmentId: string, extra = {}) => ({
      toolName: "mcp__t3-code__html_render",
      output: [
        {
          type: "text",
          text: JSON.stringify({ htmlRender: { attachmentId, title: "x", height: 300 }, ...extra }),
        },
      ],
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        render(own),
        render(other),
        render(createAttachmentId("thread-a", "html")!, { isError: true }),
        { toolName: "mcp__t3-code__html_preview", output: render(own).output },
      ]),
    ).toEqual([own]);
  });

  it("includes captured MCP App documents from any tool", () => {
    const app = createAttachmentId("thread-a", "html")!;
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        {
          toolName: "weather.get_weather",
          output: {
            t3McpApp: {
              attachmentId: app,
              server: "weather",
              tool: "get_weather",
              resourceUri: "ui://weather/dashboard",
            },
            result: { content: [] },
          },
        },
      ]),
    ).toEqual([app]);
  });
});

describe("threadQuestionImageAttachmentIds", () => {
  it("collects the chat's own card pictures and skips a fork's source pictures", () => {
    const own = (name: string) => ({ attachmentId: createAttachmentId("thread-a")!, name });
    const reference = own("current.png");
    const optionA = own("a.png");
    const source = { attachmentId: createAttachmentId("thread-b")!, name: "b.png" };
    expect(
      threadQuestionImageAttachmentIds("thread-a", [
        {
          questions: [
            {
              image: reference,
              options: [{ image: optionA }, { image: source }, { label: "Neither" }],
            },
          ],
        },
        { questions: "not a list" },
        { questions: [{ image: { attachmentId: 7 } }, null] },
        {},
      ]),
    ).toEqual([reference.attachmentId, optionA.attachmentId]);
  });
});

describe("classifyAttachmentStoreRelativeSegments", () => {
  it("distinguishes finalized thread attachments, unowned brief files, and private store entries", () => {
    const uuid = "44444444-4444-4444-8444-444444444444";
    expect(classifyAttachmentStoreRelativeSegments(["push-1206-RULES.md"])).toEqual({
      kind: "unowned",
    });
    expect(classifyAttachmentStoreRelativeSegments(["scroll-bug-1225-end.png"])).toEqual({
      kind: "unowned",
    });
    expect(classifyAttachmentStoreRelativeSegments(["push-1219", "RULES.md"])).toEqual({
      kind: "unowned",
    });
    expect(parseAttachmentFileThreadSegment("push-1206-RULES.md")).toBeNull();

    expect(classifyAttachmentStoreRelativeSegments([`tree-root-${uuid}.png`])).toEqual({
      kind: "thread",
      threadSegment: "tree-root",
    });
    expect(classifyAttachmentStoreRelativeSegments([`tree-root-${uuid}.original.png`])).toEqual({
      kind: "thread",
      threadSegment: "tree-root",
    });
    expect(
      classifyAttachmentStoreRelativeSegments([
        `workstation-5b82343a79938425482e381a-${uuid}-md.md`,
      ]),
    ).toEqual({
      kind: "thread",
      threadSegment: "workstation-5b82343a79938425482e381a",
    });
    expect(parseAttachmentFileThreadSegment(`tree-root-${uuid}.png`)).toBe("tree-root");

    for (const privateSegments of [
      [`pending-${uuid}.png`],
      [`pending-${uuid}-mp4.mp4`],
      [`pending-${uuid}.original.png`],
      [`tree-root-${uuid}.png.1234.part`],
      ["push-1206-RULES.md.part"],
      [`.chat-send-${"a".repeat(32)}`, "0"],
      [".move-thread-1", `tree-root-${uuid}.png`],
      [`picture~${"a".repeat(64)}~${uuid}.png`],
    ]) {
      expect(classifyAttachmentStoreRelativeSegments(privateSegments)).toEqual({
        kind: "private",
      });
    }
    expect(parseAttachmentFileThreadSegment(`pending-${uuid}.png`)).toBeNull();
    expect(parseAttachmentFileThreadSegment(`tree-root-${uuid}.png.1234.part`)).toBeNull();
  });
});
