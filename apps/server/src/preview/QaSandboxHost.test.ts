import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as Host from "./QaSandboxHost.ts";

const plainLaunch = Layer.succeed(AgentScope, {
  wrap: ({ command, args }) => Effect.succeed({ command, args: [...args] }),
  oomKilled: () => Effect.succeed(false),
  stop: () => Effect.void,
  clear: () => Effect.void,
});

it.live("says at once that the sandbox's server died instead of waiting two minutes for it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "qa-host-test-" });
    for (const directory of ["apps/server/src", "apps/server/scripts", "apps/web"])
      yield* fs.makeDirectory(`${checkout}/${directory}`, { recursive: true });
    yield* fs.makeDirectory(`${checkout}/node_modules/.bin`, { recursive: true });
    yield* fs.writeFileString(`${checkout}/apps/server/src/bin.ts`, "process.exit(3);\n");
    yield* fs.writeFileString(`${checkout}/apps/server/scripts/acp-mock-agent.ts`, "");
    const web = `${checkout}/node_modules/.bin/vp`;
    yield* fs.writeFileString(web, "#!/bin/sh\nexec sleep 30\n");
    yield* fs.chmod(web, 0o755);

    const host = yield* Host.QaSandboxHost;
    const files = yield* host.prepare("host-test", checkout);
    yield* host.launch(files);
    const failure = yield* host
      .ready(files)
      .pipe(
        Effect.flip,
        Effect.timeout("10 seconds"),
        Effect.ensuring(host.dispose(files, false).pipe(Effect.ignore)),
      );
    expect(failure.message).toBe(
      "QA sandbox readiness failed: its server stopped with exit code 3.",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Host.layer.pipe(Layer.provideMerge(plainLaunch), Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
