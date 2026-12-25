import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  v2Now,
  v2Projection,
  v2ShellSnapshot,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OverviewStatus from "./OverviewStatus.ts";

const threadId = ThreadId.make("overview-1");
const runId = RunId.make("run-1");
const message = (role: "user" | "assistant", text: string): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(role),
  threadId,
  runId,
  nodeId: null,
  role,
  text,
  attachments: [],
  streaming: false,
  createdBy: "user",
  creationSource: "web",
  createdAt: v2Now,
  updatedAt: v2Now,
});

it.effect("quotes a long earlier answer without cutting through an emoji", () =>
  Effect.gen(function* () {
    const status = yield* OverviewStatus.OverviewStatus;
    const text = yield* status.forThread(threadId, RunId.make("run-2"));
    // Codex never answers a turn with half a character in it.
    assert.include(text, "Previous question: x🚀");
    assert.include(text, "Previous answer: x🚀");
    assert.isTrue(text?.isWellFormed());
  }).pipe(
    Effect.provide(
      OverviewStatus.layer.pipe(
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getShellSnapshot: () => Effect.succeed({ ...v2ShellSnapshot, threads: [] }),
            getThreadRecords: () =>
              Effect.succeed({
                ...v2Projection,
                messages: [
                  message("user", `x${"🚀".repeat(1_000)}`),
                  message("assistant", `x${"🚀".repeat(1_000)}`),
                ],
              }),
          }),
        ),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);
