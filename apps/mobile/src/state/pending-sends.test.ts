import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { pendingSendStorage } from "./pending-sends";
import type { PendingSend } from "./pending-send-model";

vi.mock("../lib/uuid", () => ({ uuidv4: () => "unused" }));
const disk = vi.hoisted(() => ({
  contents: new Map<string, string>(),
  refuseDelete: false,
  refuseWrite: false,
}));
vi.mock("expo-file-system", () => {
  class Directory {
    create() {}
    list() {
      return Array.from(disk.contents.keys(), (name) => new File(this, name));
    }
  }
  class File {
    readonly name: string;
    readonly parentDirectory: Directory;
    constructor(parent: Directory, name: string) {
      this.name = name;
      this.parentDirectory = parent;
    }
    get exists() {
      return disk.contents.has(this.name);
    }
    create() {
      if (disk.refuseWrite) throw new Error("read only");
      disk.contents.set(this.name, "");
    }
    async text() {
      return disk.contents.get(this.name);
    }
    write(content: string) {
      disk.contents.set(this.name, content);
    }
    moveSync(target: File) {
      disk.contents.set(target.name, disk.contents.get(this.name)!);
      disk.contents.delete(this.name);
    }
    delete() {
      if (disk.refuseDelete) throw new Error("busy");
      disk.contents.delete(this.name);
    }
  }
  return { Directory, File, Paths: { document: "/documents" } };
});

const send: PendingSend = {
  id: CommandId.make("mobile-send:saved-1"),
  environmentId: EnvironmentId.make("computer"),
  threadId: ThreadId.make("thread"),
  createdAt: "2026-12-01T00:00:00.000Z",
  kind: "side-question",
  prompt: "private fixture question",
};
afterEach(() => {
  disk.contents.clear();
  disk.refuseDelete = false;
  disk.refuseWrite = false;
});

it("cannot replay the file on next launch if removal needed a replacement", async () => {
  await pendingSendStorage.write(send);
  expect((await pendingSendStorage.load()).sends).toEqual([send]);
  disk.refuseDelete = true;
  await pendingSendStorage.remove(send);
  expect([...disk.contents.values()].join("")).not.toContain(send.prompt);
  expect(await pendingSendStorage.load()).toEqual({ sends: [], errors: [] });
  disk.refuseDelete = false;
  expect(await pendingSendStorage.load()).toEqual({ sends: [], errors: [] });
  expect(disk.contents.size).toBe(0);
});

it("reports a disk that allows neither deletion nor replacement", async () => {
  await pendingSendStorage.write(send);
  disk.refuseDelete = true;
  disk.refuseWrite = true;
  await expect(pendingSendStorage.remove(send)).rejects.toThrow();
});

it("keeps a malformed file and recovers the other pending sends", async () => {
  await pendingSendStorage.write(send);
  disk.contents.set("unreadable.json", "not a saved answer");
  const result = await pendingSendStorage.load();
  expect(result.sends).toEqual([send]);
  expect(result.errors).toHaveLength(1);
  expect(disk.contents.has("unreadable.json")).toBe(true);
});
