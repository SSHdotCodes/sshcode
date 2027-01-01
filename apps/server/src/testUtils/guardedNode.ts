import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** A POSIX launcher missing the flag must fail the test without opening an Electron window. */
export const guardedNode = Effect.fnUntraced(function* (directory: string) {
  const node = yield* HostProcess.ExecutablePath;
  if (!process.versions.electron) return node;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gate = path.join(directory, "app");
  yield* fs.writeFileString(
    gate,
    `#!/bin/sh
[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 78
exec '${node.replaceAll("'", "'\\''")}' "$@"
`,
    { mode: 0o755 },
  );
  return gate;
});
