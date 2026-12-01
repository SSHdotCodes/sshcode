import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import { threadDetailToShell } from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");

it("H4: threadDetailToShell preserves movedTo and movedFrom so phone shows read-only archived moved chats", () => {
  const movedTo = {
    environmentId: EnvironmentId.make("tower"),
    threadId: ThreadId.make("dest-thread"),
    movedAt: "2026-11-30T10:00:00.000Z",
    label: "Tower",
  };
  const movedFrom = {
    environmentId: EnvironmentId.make("mac"),
    threadId: ThreadId.make("prev-thread"),
    label: "MacBook",
    movedAt: "2026-11-29T10:00:00.000Z",
  };
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      archivedAt: v2Now,
      movedTo,
      movedFrom,
      moveImport: { commandId: CommandId.make("move"), total: 1, received: 0 },
    },
  };
  const shell = threadDetailToShell(environmentId, projection);
  expect(shell.source.movedTo).toEqual(movedTo);
  expect(shell.source.movedFrom).toEqual(movedFrom);
  expect(shell.source.moveImport).toEqual(projection.thread.moveImport);
});
