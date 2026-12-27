// @effect-diagnostics nodeBuiltinImport:off globalRandom:off globalConsole:off -- A load tool, outside the server.
/**
 * Kills the server with SIGKILL at random moments while agents stream, and compares everything
 * its clients were told with what it stored. Run through `subagent-stream-load.ts --mode crash`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "../../packages/contracts/src/index.ts";
import type { LoadClient } from "./start-timeline.ts";

interface Told {
  readonly sequence: number;
  readonly event: OrchestrationV2DomainEvent;
  /** The text is what follows this many characters. */
  readonly textFrom: number;
}
interface Heard {
  readonly events: Array<Told>;
  readonly commands: Array<{ readonly commandId: string; readonly sequence: number }>;
  /** Sent, and not answered before the server died: they may or may not be stored. */
  sent: number;
  outOfOrder: number;
}

const DISPATCH = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;

/** Everything stored since `after`, held against what was heard. */
function compare(dbPath: string, checkDir: string, after: number, heard: Heard) {
  // A copy, so the server's own recovery still finds the files as the kill left them.
  const copy = NodePath.join(checkDir, `checked-${process.pid}.sqlite`);
  for (const end of ["", "-wal"]) {
    if (NodeFS.existsSync(dbPath + end)) {
      NodeFS.copyFileSync(dbPath + end, copy + end, NodeFS.constants.COPYFILE_FICLONE);
    }
  }
  const db = new NodeSqlite.DatabaseSync(copy);
  const problems: Array<string> = [];
  try {
    const all = <Row>(sql: string, ...params: Array<string | number>) =>
      db.prepare(sql).all(...params) as Array<Row>;
    const damage = all<{ integrity_check: string }>("PRAGMA integrity_check");
    if (damage[0]?.integrity_check !== "ok") problems.push(`damaged: ${JSON.stringify(damage)}`);

    const stored = new Map(
      all<{
        sequence: number;
        event_id: string;
        stream_id: string;
        stream_version: number;
        event_type: string;
        payload_json: string;
      }>("SELECT * FROM orchestration_events WHERE sequence > ? ORDER BY sequence", after).map(
        (row) => [row.sequence, row],
      ),
    );
    for (const { sequence, event, textFrom } of heard.events) {
      const row = stored.get(sequence);
      if (row === undefined || row.event_id !== event.id || row.stream_id !== event.threadId) {
        problems.push(`told ${sequence} ${event.id}, stored ${row?.event_id ?? "nothing"}`);
      } else if (event.type === "message.updated") {
        const text = (JSON.parse(row.payload_json) as { text: string }).text;
        if (text.slice(textFrom) !== event.payload.text) problems.push(`other text ${sequence}`);
      }
    }
    for (const { commandId, sequence } of heard.commands) {
      const [receipt] = all<{ result_sequence: number }>(
        "SELECT result_sequence FROM orchestration_command_receipts WHERE command_id = ?",
        commandId,
      );
      if (receipt?.result_sequence !== sequence) problems.push(`answered ${commandId}, not stored`);
    }

    // Each chat's events follow each other without a gap, in the order of the whole log.
    const versions = new Map<string, number>();
    for (const { sequence, stream_id, stream_version } of stored.values()) {
      const last = versions.get(stream_id);
      if (last !== undefined && stream_version !== last + 1) {
        problems.push(`${stream_id} goes from ${last} to ${stream_version} at ${sequence}`);
      }
      versions.set(stream_id, stream_version);
    }
    // Every row is what the last event about it says.
    const lastOf = new Map<string, string>();
    for (const { event_type, payload_json } of stored.values()) {
      if (event_type !== "message.updated" && event_type !== "turn-item.updated") continue;
      lastOf.set(`${event_type}:${(JSON.parse(payload_json) as { id: string }).id}`, payload_json);
    }
    const message = db.prepare(
      "SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ?",
    );
    const item = db.prepare(
      "SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?",
    );
    for (const [key, payload] of lastOf) {
      const type = key.slice(0, key.indexOf(":"));
      const id = key.slice(type.length + 1);
      const row = (type === "message.updated" ? message : item).get(id) as
        | { payload_json: string }
        | undefined;
      // A row that grows keeps spare spaces at its end.
      if (row?.payload_json.trimEnd() !== payload)
        problems.push(`row of ${id} is not its last event`);
    }
    const [read] = all<{ last_sequence: number }>(
      `SELECT last_sequence FROM orchestration_v2_projection_metadata
       WHERE projection_name = 'thread-projections'`,
    );
    const newest = Math.max(after, ...stored.keys());
    if (stored.size > 0 && read?.last_sequence !== newest) {
      problems.push(`rows read up to ${read?.last_sequence}, log ends at ${newest}`);
    }
    return { problems, stored: stored.size, newest, chats: versions.size };
  } finally {
    db.close();
    for (const end of ["", "-wal", "-shm"]) NodeFS.rmSync(copy + end, { force: true });
  }
}

export async function crashUnderLoad(input: {
  readonly dbPath: string;
  /** Where copies of the database are looked at, such as off a disk that is full. */
  readonly checkDir: string;
  readonly chats: ReadonlyArray<ThreadId>;
  readonly watched: number;
  readonly controls: ReadonlyArray<ThreadId>;
  readonly intervalMs: number;
  readonly kills: number;
  /** A kill comes at a random moment of this long after the agents are asked to start. */
  readonly withinMs: number;
  readonly connect: (scope: Scope.Scope) => Promise<LoadClient>;
  readonly stop: (signal: "SIGKILL") => Promise<unknown>;
  readonly start: () => Promise<unknown>;
}) {
  const results: Array<Record<string, unknown>> = [];
  let after = 0;
  for (let kill = 1; kill <= input.kills; kill += 1) {
    const heard: Heard = { events: [], commands: [], sent: 0, outOfOrder: 0 };
    const scope = Effect.runSync(Scope.make());
    const client = await input.connect(scope);
    const run = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromiseExit(Effect.interruptible(effect));
    const first = new NodeSqlite.DatabaseSync(input.dbPath, { readOnly: true });
    after = (
      first.prepare("SELECT MAX(sequence) AS newest FROM orchestration_events").get() as {
        newest: number;
      }
    ).newest;
    first.close();

    let alive = true;
    for (const threadId of [...input.chats.slice(0, input.watched), ...input.controls]) {
      let last = 0;
      void run(
        client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
          Stream.runForEach((frame) =>
            Effect.sync(() => {
              if (frame.kind === "snapshot") last = frame.snapshotSequence;
              if (frame.kind !== "event" || !("sequence" in frame)) return;
              if (frame.sequence <= last) heard.outOfOrder += 1;
              last = frame.sequence;
              if (frame.sequence <= after) return;
              heard.events.push({
                sequence: frame.sequence,
                event: frame.event as OrchestrationV2DomainEvent,
                textFrom: "textAppendFrom" in frame ? (frame.textAppendFrom ?? 0) : 0,
              });
            }),
          ),
        ),
      );
    }
    const command = async (request: Parameters<LoadClient[typeof DISPATCH]>[0]) => {
      heard.sent += 1;
      const exit = await run(client[DISPATCH](request));
      if (Exit.isSuccess(exit)) {
        heard.commands.push({ commandId: request.commandId, sequence: exit.value.sequence });
      }
    };
    const send = (threadId: ThreadId, agent: number, durationMs: number) =>
      command({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`crash-send-${NodeCrypto.randomUUID()}`),
        threadId,
        messageId: MessageId.make(`crash-message-${NodeCrypto.randomUUID()}`),
        text: `Crash run durationMs=${durationMs} intervalMs=${input.intervalMs} agent=${agent}`,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
    const waiting = [...input.chats.entries()];
    for (let lane = 0; lane < 24; lane += 1) {
      void (async () => {
        for (let next = waiting.shift(); alive && next !== undefined; next = waiting.shift()) {
          await send(next[1], next[0], 60_000);
        }
      })();
    }
    for (const [index, threadId] of input.controls.entries()) {
      void (async () => {
        while (alive) {
          await send(threadId, 900 + index, 20_000);
          await NodeTimersPromises.setTimeout(200);
          const shell = await run(client[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({ threadId }));
          const runId: RunId | null | undefined = Exit.isSuccess(shell)
            ? shell.value?.activeRunId
            : undefined;
          if (!alive || !runId) continue;
          await command({
            type: "run.interrupt",
            commandId: CommandId.make(`crash-stop-${NodeCrypto.randomUUID()}`),
            threadId,
            runId,
          });
          await NodeTimersPromises.setTimeout(100);
        }
      })();
    }

    const livedMs = 1_000 + Math.floor(Math.random() * input.withinMs);
    await NodeTimersPromises.setTimeout(livedMs);
    alive = false;
    await input.stop("SIGKILL");
    // What was already on its way still counts as told.
    await NodeTimersPromises.setTimeout(150);
    const found = compare(input.dbPath, input.checkDir, after, heard);
    const wal = NodeFS.statSync(`${input.dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    results.push({
      kill,
      livedMs,
      told: heard.events.length,
      answered: heard.commands.length,
      unanswered: heard.sent - heard.commands.length,
      outOfOrder: heard.outOfOrder,
      stored: found.stored,
      storedPerSec: Math.round((found.stored / livedMs) * 1000),
      chats: found.chats,
      walMb: Math.round(wal / 1024 / 1024),
      problems: found.problems.slice(0, 5),
      problemCount: found.problems.length,
    });
    console.log(`[crash] ${JSON.stringify(results.at(-1))}`);
    void Effect.runPromiseExit(Scope.close(scope, Exit.void));
    if (found.problems.length > 0) {
      for (const end of ["", "-wal"].filter((name) => NodeFS.existsSync(input.dbPath + name))) {
        const kept = NodePath.join(input.checkDir, `problem-${kill}.sqlite${end}`);
        NodeFS.copyFileSync(input.dbPath + end, kept, NodeFS.constants.COPYFILE_FICLONE);
      }
    }
    if (kill < input.kills) await input.start();
  }
  const sum = (key: string) => results.reduce((total, row) => total + Number(row[key]), 0);
  return {
    kills: results.length,
    told: sum("told"),
    answered: sum("answered"),
    unanswered: sum("unanswered"),
    stored: sum("stored"),
    outOfOrder: sum("outOfOrder"),
    problems: sum("problemCount"),
    results,
  };
}
