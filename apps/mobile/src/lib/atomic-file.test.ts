import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  write: vi.fn<(contents: string, options?: unknown) => Promise<void>>(),
  moveSync: vi.fn(),
  delete: vi.fn(),
  exists: true,
}));

vi.mock("expo-file-system", () => ({
  File: class MockFile {
    readonly parentDirectory: string;
    readonly name: string;
    constructor(parentDirectory: string, name: string) {
      this.parentDirectory = parentDirectory;
      this.name = name;
    }
    create() {}
    write(contents: string, options?: unknown) {
      return harness.write(contents, options);
    }
    moveSync() {
      return harness.moveSync();
    }
    get exists() {
      return harness.exists;
    }
    delete() {
      return harness.delete();
    }
  },
}));

import { writeFileAtomically } from "./atomic-file";

const target = { parentDirectory: "file:///cache", name: "photo.jpg" } as never;

beforeEach(() => {
  harness.write.mockReset().mockResolvedValue(undefined);
  harness.moveSync.mockReset();
  harness.delete.mockReset();
  harness.exists = true;
});

describe("writeFileAtomically", () => {
  it("removes the temp file and rethrows when writing fails", async () => {
    const failure = new Error("disk full");
    harness.write.mockRejectedValueOnce(failure);
    await expect(writeFileAtomically(target, "bytes")).rejects.toBe(failure);
    expect(harness.delete).toHaveBeenCalledTimes(1);
    expect(harness.moveSync).not.toHaveBeenCalled();
  });

  it("removes the temp file and rethrows when moving fails", async () => {
    const failure = new Error("rename failed");
    harness.moveSync.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(writeFileAtomically(target, "bytes")).rejects.toBe(failure);
    expect(harness.delete).toHaveBeenCalledTimes(1);
  });

  it("preserves the original error if cleanup also fails", async () => {
    const failure = new Error("disk full");
    harness.write.mockRejectedValueOnce(failure);
    harness.delete.mockImplementationOnce(() => {
      throw new Error("unlink failed");
    });
    await expect(writeFileAtomically(target, "bytes")).rejects.toBe(failure);
  });
});
