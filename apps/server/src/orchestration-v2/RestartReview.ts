import type { MonitorInfo, RestartReview, RestartWork } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MonitorService } from "../monitors/MonitorService.ts";
import { ApiKeyStore } from "../secrets/ApiKeyStore.ts";
import { findKeptCommands } from "./KeptCommands.ts";
import { readRunningCommands } from "./RunningCommands.ts";

const oneLine = (title: string | null | undefined) =>
  (title ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 100) || "Untitled";

/**
 * What a planned restart of this server would cut and what goes on: for the update dialogs, a
 * waiting update and the release script.
 *
 * Commands carry the name of their chat only: a label an agent gave one can be the command itself.
 */
export const readRestartReview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const ran = (startedAt: number) => Math.max(0, Math.floor((now - startedAt) / 1_000));
  const commandName = (chatTitle: string | null | undefined) => `Command · ${oneLine(chatTitle)}`;
  const cut: RestartWork[] = [];
  const kept: RestartWork[] = [];
  const commands = yield* readRunningCommands;
  // A live match is only a candidate. The scope might change or its first save
  // fail during shutdown. Offer to wait until the command is actually a job.
  const candidates = yield* findKeptCommands(commands);
  const { listAll, commandOf } = yield* MonitorService;
  const monitors: ReadonlyArray<MonitorInfo> = listAll ? yield* listAll : [];
  // A command that gets its key through the provider's address sends its requests through this
  // server, so it ends with it, also as a durable job. One that holds its key itself goes on.
  const ending = Option.match(yield* Effect.serviceOption(ApiKeyStore), {
    onNone: () => [],
    onSome: ({ projectCommands }) => projectCommands?.endWithServer() ?? [],
  });
  const lines = (threadId: string) => [
    ...commands.flatMap((command) => (command.threadId === threadId ? [command.input] : [])),
    ...monitors.flatMap((monitor) =>
      monitor.threadId === threadId ? [commandOf?.(monitor.monitorId) ?? ""] : [],
    ),
  ];
  const endsWithKey = (threadId: string, line: string | undefined) =>
    ending.some(
      ({ thread, ticket }) =>
        thread === threadId &&
        // Started from a script, its ticket is in no command line: any work of the chat may be it.
        (line?.includes(ticket) || !lines(threadId).some((other) => other.includes(ticket))),
    );
  for (const command of commands)
    cut.push({
      id: command.id,
      name: commandName(command.chatTitle),
      ranSeconds: command.startedAt === undefined ? 0 : ran(command.startedAt),
      ...(candidates.has(command.id) && !endsWithKey(command.threadId, command.input)
        ? { mayContinue: true }
        : {}),
    });
  if (monitors.length > 0) {
    const chats = new Map(
      (yield* sql<{
        readonly id: string;
        readonly title: string | null;
        readonly runtimeMode: string | null;
      }>`
        SELECT thread_id AS "id", title, runtime_mode AS "runtimeMode"
        FROM orchestration_v2_projection_threads
        WHERE ${sql.in("thread_id", [...new Set(monitors.map((monitor) => monitor.threadId))])}
          AND archived_at IS NULL AND deleted_at IS NULL
      `).map((chat) => [chat.id, chat]),
    );
    for (const monitor of monitors) {
      // Recovery checks the chat's current access, even for an already running job.
      const chat = chats.get(monitor.threadId);
      const allowed = chat?.runtimeMode === "full-access";
      if (monitor.state === "stopping" || (allowed && monitor.restartable && !monitor.durable))
        continue;
      const chatTitle = chat?.title;
      const goesOn =
        allowed &&
        monitor.durable &&
        !endsWithKey(monitor.threadId, commandOf?.(monitor.monitorId));
      (goesOn ? kept : cut).push({
        id: monitor.monitorId,
        name: monitor.adoptedFrom
          ? commandName(chatTitle)
          : `${oneLine(monitor.description)} · ${oneLine(chatTitle)}`,
        ranSeconds: ran(monitor.startedAt),
        // A durable job ends by itself some day, so waiting for it is worth offering.
        ...(monitor.persistent && !monitor.durable ? { persistent: true } : {}),
      });
    }
  }
  const longestFirst = (work: ReadonlyArray<RestartWork>) =>
    work.toSorted((a, b) => b.ranSeconds - a.ranSeconds);
  return { cut: longestFirst(cut), kept: longestFirst(kept) } satisfies RestartReview;
});
