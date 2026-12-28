// @effect-diagnostics nodeBuiltinImport:off -- Desktop media is materialized on the local machine for Finder and Quick Look.
// @effect-diagnostics globalDate:off globalTimers:off -- The temp store schedules its own bounded cleanup outside an Effect fiber.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DESKTOP_MEDIA_MAX_BYTES } from "@t3tools/contracts";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { saveFileName } from "@t3tools/shared/saveFileName";
import { markDownloaded } from "./copiedFiles.ts";

export const MAX_DESKTOP_MEDIA_BYTES = DESKTOP_MEDIA_MAX_BYTES;
/** A picture can have several prepared revisions. Make room for new files by dropping the oldest. */
const MAX_TEMP_MEDIA_BYTES = 512 * 1024 * 1024;
export const MAX_TEMP_MEDIA_FILES = 256;
const MEDIA_LIFETIME_MS = 10 * 60 * 1000;

export function validateDesktopMediaInput(
  value: unknown,
): value is { name: string; mimeType: string; bytes: Uint8Array } {
  if (
    typeof value !== "object" ||
    value === null ||
    !("name" in value) ||
    !("mimeType" in value) ||
    !("bytes" in value)
  )
    return false;
  const fileDrag =
    value.mimeType === "application/octet-stream" && "dragOnly" in value && value.dragOnly === true;
  return (
    typeof value.name === "string" &&
    value.name.length > 0 &&
    value.name.length <= 255 &&
    typeof value.mimeType === "string" &&
    value.mimeType.length <= 100 &&
    (fileDrag || /^(image|video)\/[a-z0-9.+*-]+$/i.test(value.mimeType)) &&
    value.bytes instanceof Uint8Array &&
    (fileDrag || value.bytes.byteLength > 0) &&
    value.bytes.byteLength <= MAX_DESKTOP_MEDIA_BYTES
  );
}

function safeMediaName(name: string, mimeType: string): string {
  const safe =
    Array.from(name, (character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || "\\/:".includes(character)
        ? "_"
        : character,
    )
      .join("")
      .replace(/^\.+/, "")
      .slice(0, 180) || "media";
  const extension = NodePath.extname(safe).toLowerCase();
  // Finder and Quick Look read an iPhone's HEIC photo, which the app itself cannot show.
  if (mediaMimeTypeFromExtension(extension) || extension === ".heic" || extension === ".heif")
    return safe;
  const fallback =
    mimeType === "image/heic" || mimeType === "image/heif"
      ? `.${mimeType.slice("image/".length)}`
      : mimeType === "image/jpeg"
        ? ".jpg"
        : mimeType === "image/gif"
          ? ".gif"
          : mimeType === "image/webp"
            ? ".webp"
            : mimeType.startsWith("video/")
              ? ".mp4"
              : ".png";
  return safe + fallback;
}

// Only the primary server can authenticate these fields. The renderer supplies the
// single-use ticket from Save file, never a path or a server address.
const decodeOriginal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      kind: Schema.Literal("file-save"),
      fileName: Schema.String,
      filePath: Schema.String,
      device: Schema.String,
      inode: Schema.String,
    }),
  ),
);

type FileEntry = {
  readonly path: string;
  readonly dragOnly: boolean;
  readonly directory: string | null;
  readonly senderId?: number;
  readonly size: number;
  readonly expiresAt: number;
};

/** Owns only randomly named directories under the operating system's temp directory. */
export class DesktopMediaStore {
  private readonly entries = new Map<string, FileEntry>();
  private previewToken: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  static async create() {
    return new DesktopMediaStore(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sshcode-media-")),
    );
  }

  private serialized<A>(operation: () => Promise<A>): Promise<A> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async prepare(input: unknown): Promise<string> {
    if (!validateDesktopMediaInput(input)) throw new Error("Invalid media data.");
    return this.serialized(async () => {
      if (this.disposed) throw new Error("Media preparation is unavailable.");
      await this.cleanExpired();
      await this.makeRoom(input.bytes.byteLength);
      const token = NodeCrypto.randomUUID();
      const directory = NodePath.join(this.root, token);
      // Recursive: macOS removes the root itself once it lay unused for some days.
      await NodeFSP.mkdir(directory, { mode: 0o700, recursive: true });
      const dragOnly = input.mimeType === "application/octet-stream";
      const filePath = NodePath.join(
        directory,
        dragOnly ? saveFileName(input.name) : safeMediaName(input.name, input.mimeType),
      );
      try {
        await NodeFSP.writeFile(filePath, input.bytes, { mode: 0o600, flag: "wx" });
        if (dragOnly) await markDownloaded(filePath);
      } catch (error) {
        await NodeFSP.rm(directory, { recursive: true, force: true });
        throw error;
      }
      this.entries.set(token, {
        path: filePath,
        dragOnly,
        directory,
        size: input.bytes.byteLength,
        expiresAt: Date.now() + MEDIA_LIFETIME_MS,
      });
      this.scheduleCleanup();
      return token;
    });
  }
  async prepareOriginal(
    ticket: string,
    senderId: number,
    verify: (route: string) => Promise<boolean>,
  ) {
    const payload = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(ticket)?.[1];
    if (!payload || this.disposed) return null;
    const decoded = decodeOriginal(Buffer.from(payload, "base64url").toString("utf8"));
    if (Option.isNone(decoded) || !(await verify(`/api/assets/${ticket}/download`))) return null;
    const { fileName, filePath, device, inode } = decoded.value;
    if (
      !NodePath.isAbsolute(filePath) ||
      NodePath.basename(filePath).normalize() !== fileName.normalize()
    )
      return null;
    const info = await NodeFSP.lstat(filePath, { bigint: true }).catch(() => null);
    if (
      !info?.isFile() ||
      String(info.dev) !== device ||
      String(info.ino) !== inode ||
      this.disposed
    )
      return null;
    return this.serialized(async () => {
      if (this.disposed) return null;
      await this.makeRoom(0);
      const token = NodeCrypto.randomUUID();
      this.entries.set(token, {
        path: filePath,
        dragOnly: true,
        directory: null,
        senderId,
        size: 0,
        expiresAt: Date.now() + 2000,
      });
      this.scheduleCleanup();
      // A project reached through a link has a different path in the tree. This
      // is the exact path macOS will give back for a drop into the composer.
      return { token, path: filePath };
    });
  }
  get(token: unknown, purpose: "preview" | "drag" = "preview", senderId?: number): string | null {
    if (typeof token !== "string") return null;
    const entry = this.entries.get(token);
    if (!entry || (entry.dragOnly && purpose !== "drag")) return null;
    if (entry.directory === null) {
      if (entry.senderId !== senderId || entry.expiresAt <= Date.now()) return null;
      this.entries.delete(token);
    }
    return entry.path;
  }
  pinPreview(token: string) {
    this.previewToken = token;
    this.scheduleCleanup();
  }
  closePreview(token: string): boolean {
    if (this.previewToken !== token) return false;
    this.previewToken = null;
    this.scheduleCleanup();
    return true;
  }
  private async remove(token: string, entry: FileEntry) {
    this.entries.delete(token);
    if (entry.directory !== null)
      await NodeFSP.rm(entry.directory, { recursive: true, force: true });
  }
  private async cleanExpired() {
    const now = Date.now();
    for (const [token, entry] of this.entries) {
      if (token === this.previewToken || entry.expiresAt > now) continue;
      await this.remove(token, entry);
    }
  }
  private async makeRoom(size: number) {
    let total = [...this.entries.values()].reduce((sum, entry) => sum + entry.size, 0);
    for (const [token, entry] of this.entries) {
      if (this.entries.size < MAX_TEMP_MEDIA_FILES && total + size <= MAX_TEMP_MEDIA_BYTES) return;
      if (token === this.previewToken) continue;
      total -= entry.size;
      await this.remove(token, entry);
    }
  }
  private scheduleCleanup() {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    const deadlines = [...this.entries]
      .filter(([token]) => token !== this.previewToken)
      .map(([, entry]) => entry.expiresAt);
    if (!deadlines.length) {
      this.timer = null;
      return;
    }
    this.timer = setTimeout(
      () => {
        void this.serialized(() => this.cleanExpired())
          .catch(() => undefined)
          .finally(() => {
            if (!this.disposed) this.scheduleCleanup();
          });
      },
      Math.max(1, Math.min(...deadlines) - Date.now()),
    );
    this.timer.unref();
  }
  async dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.queue;
    this.entries.clear();
    await NodeFSP.rm(this.root, { recursive: true, force: true });
  }
}
