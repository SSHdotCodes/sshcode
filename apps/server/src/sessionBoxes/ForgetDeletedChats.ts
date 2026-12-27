/**
 * What this server keeps for each chat outside its database (switches and activity days, its tab,
 * its picture, its short name) goes when the chat is deleted. Deleting is final, so nothing asks
 * for it again, and each of these files is written whole on every change.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ComposerSync from "../drafts/ComposerSync.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked, forkParkedChore } from "../serverActivation.ts";
import * as BoxFaces from "./boxFaces.ts";
import { forgetBoxNames } from "./boxNamerCache.ts";
import * as ChatControls from "./chatControls.ts";
import * as ChatTabs from "./chatTabs.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const boxFaces = yield* BoxFaces.BoxFaces;
    const chatControls = yield* ChatControls.ChatControls;
    const chatTabs = yield* ChatTabs.ChatTabs;
    const composerSync = yield* ComposerSync.ComposerSync;

    const forget = (threadIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (threadIds.length === 0) return;
        boxFaces.forget(threadIds);
        chatControls.forget(threadIds);
        forgetBoxNames(threadIds);
        yield* composerSync
          .forget(threadIds)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not forget synced drafts of deleted chats.", { cause }),
            ),
          );
        // Last: this one tells the windows when a tab goes.
        chatTabs.forget(threadIds);
      });

    yield* forkParked(
      Orchestrator.streamDomainEventsFiltered(orchestrator, {
        eventTypes: ["thread.deleted"],
      }).pipe(
        Stream.runForEach((event) => forget([event.threadId])),
        Effect.catchCause((cause) =>
          Effect.logWarning("Deleted chats are no longer forgotten.", { cause }),
        ),
      ),
    );
    // Chats deleted before this was here, or in the moment a server stopped.
    yield* forkParkedChore(
      sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL
      `.pipe(
        Effect.flatMap((rows) => forget(rows.map((row) => row.thread_id))),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not forget the chats deleted before.", { cause }),
        ),
      ),
    );
  }),
);
