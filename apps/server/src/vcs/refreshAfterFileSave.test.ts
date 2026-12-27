import { assert, it } from "@effect/vitest";
import { AuthFilesystemWriteScope, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { workspaceFileRpcHandlers } from "../ws.ts";

it.effect("files saved in the app's editor refresh the changes once every two seconds", () => {
  const read: string[] = [];
  let saveFails = false;
  const handlers = workspaceFileRpcHandlers({
    sessionScopes: [AuthFilesystemWriteScope],
    isOwner: false,
    workspaceScope: { assertWorkspaceCwd: () => Effect.void },
    workspaceFileSystem: {
      writeFile: () =>
        saveFails ? Effect.fail({ _tag: "WorkspacePathOutsideRootError" }) : Effect.succeed({}),
    },
    vcsStatus: {
      refreshLocalStatus: (cwd: string, options?: { readonly filesSaved: boolean }) =>
        Effect.suspend(() => {
          assert.isTrue(options?.filesSaved);
          read.push(cwd);
          return read.length === 1 ? Effect.fail({ message: "Git is busy" }) : Effect.succeed({});
        }),
    },
  } as never);
  const save = (cwd: string) =>
    Effect.exit(
      handlers[WS_METHODS.projectsWriteFile]({ cwd, relativePath: "a.ts", contents: "a" }),
    );
  return Effect.gen(function* () {
    yield* save("/repo");
    yield* TestClock.adjust("1 second");
    yield* save("/repo");
    yield* save("/other");
    assert.deepEqual(read, []);
    yield* TestClock.adjust("3 seconds");
    assert.deepEqual(read, ["/repo", "/other"]);

    // The read that failed is no reason to skip the next one.
    yield* save("/repo");
    yield* TestClock.adjust("2 seconds");
    assert.deepEqual(read, ["/repo", "/other", "/repo"]);

    saveFails = true;
    yield* save("/repo");
    yield* TestClock.adjust("10 seconds");
    assert.lengthOf(read, 3);
  });
});
