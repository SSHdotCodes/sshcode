import {
  AutoModelFeedback as Feedback,
  type AutoModelPreference,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { autoTaskKind } from "@t3tools/shared/autoModel/taskKind";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { appendAutoModelRecord, canRecordAutoModelFeedback } from "./feedback.logic.ts";

const decodeFeedback = Schema.decodeUnknownEffect(Feedback);
const encodeFeedback = Schema.encodeEffect(Schema.fromJsonString(Feedback));

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const readRow = Schema.decodeUnknownOption(Schema.fromJsonString(Feedback));
const MAX_AGE = 30 * 86400_000;
export function recentStarts(contents: string, now: number) {
  const recent = new Map<string, Feedback>();
  for (const line of contents.trim().split("\n").slice(-2000)) {
    const row = Option.getOrUndefined(readRow(line));
    if (!row || recent.has(row.threadId)) continue;
    const age = now - Date.parse(row.at);
    if (Number.isFinite(age) && age >= 0 && age <= MAX_AGE) recent.set(row.threadId, row);
  }
  return recent;
}

export function aggregateChoices(
  starts: ReadonlyMap<string, Feedback>,
  titles: readonly { thread_id: string; title: string }[],
): AutoModelPreference[] {
  const votes = new Map<string, AutoModelPreference>();
  for (const { thread_id, title } of titles) {
    const row = starts.get(thread_id);
    if (!row) continue;
    const task = row.task ?? autoTaskKind(title);
    const entry = ({ instanceId, model }: Feedback["chosenModel"]) => {
      const key = JSON.stringify([task, instanceId, model]);
      return {
        key,
        counts: votes.get(key) ?? {
          task,
          instanceId,
          model,
          starts: 0,
          accepts: 0,
          overrides: 0,
          declined: 0,
        },
      };
    };
    const chosen = entry(row.chosenModel);
    const offered = row.shown && row.suggestedModel ? entry(row.suggestedModel) : undefined;
    const different =
      offered !== undefined && offered.key !== chosen.key && row.manualPick === true;
    votes.set(chosen.key, {
      ...chosen.counts,
      starts: chosen.counts.starts + 1,
      accepts: chosen.counts.accepts + Number(row.accepted && offered !== undefined && !different),
      overrides: chosen.counts.overrides + Number(different),
    });
    if (offered && different)
      votes.set(offered.key, { ...offered.counts, declined: offered.counts.declined + 1 });
  }
  return [...votes.values()]
    .sort(
      (a, b) =>
        b.overrides + b.declined + b.accepts - a.overrides - a.declined - a.accepts ||
        b.starts - a.starts,
    )
    .slice(0, 64);
}

export class AutoModelFeedback extends Context.Service<
  AutoModelFeedback,
  {
    readonly preferences: (
      session: AuthenticatedSession,
    ) => Effect.Effect<ReadonlyArray<AutoModelPreference>>;
    readonly record: (
      session: AuthenticatedSession,
      input: Feedback,
    ) => Effect.Effect<void, EnvironmentAuthorizationError>;
  }
>()("t3/autoModel/AutoModelFeedback") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const file = path.join(config.stateDir, "auto-model-feedback.ndjson");
  const lock = yield* Semaphore.make(1);
  // One bounded lookup on the first evaluation and after a new owner start.
  // Historical records did not have a task tag, so use the local chat title.
  // No message text, saved samples, or thread identifiers leave this service.
  const client = yield* Effect.serviceOption(SqlClient.SqlClient);
  const [readPreferences, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      if (Option.isNone(client)) return [];
      const stat = yield* fs.stat(file);
      if (Number(stat.size) > 8 * 1024 * 1024) return [];
      const starts = recentStarts(yield* fs.readFileString(file), yield* Clock.currentTimeMillis);
      if (starts.size === 0) return [];
      const sql = client.value;
      const titles = yield* sql<{ thread_id: string; title: string }>`
        SELECT thread_id, substr(title,1,700) AS title FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN (SELECT value FROM json_each(${encodeIds([...starts.keys()])}))
          AND json_extract(payload_json,'$.createdBy')='user'
      `;
      return aggregateChoices(starts, titles);
    }).pipe(Effect.orElseSucceed(() => [] as AutoModelPreference[])),
    "2 minutes",
  );
  const record = Effect.fn("AutoModelFeedback.record")(function* (
    session: AuthenticatedSession,
    input: Feedback,
  ) {
    if (!canRecordAutoModelFeedback(session)) {
      return yield* new EnvironmentAuthorizationError({
        message: "Only an owner session may record Auto model feedback.",
        ...authScopeRequiredResponse(AuthSettingsWriteScope),
      });
    }
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          // Decode again at the service boundary to strip unknown fields, including prompt text.
          const value = yield* decodeFeedback(input);
          const contents = yield* fs
            .readFileString(file)
            .pipe(
              Effect.catch((error) =>
                error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
              ),
            );
          const encoded = yield* encodeFeedback(value);
          const next = appendAutoModelRecord(contents, encoded);
          if (next.rewrite) {
            yield* fs.writeFileString(`${file}.tmp`, next.contents);
            yield* fs.rename(`${file}.tmp`, file);
          } else {
            yield* fs.writeFileString(file, next.contents, { flag: "a" });
          }
          yield* invalidate;
        }),
      )
      .pipe(Effect.catch(() => Effect.logWarning("Auto model feedback could not be saved.")));
  });
  return AutoModelFeedback.of({
    record,
    preferences: (session) =>
      canRecordAutoModelFeedback(session) ? readPreferences : Effect.succeed([]),
  });
});

export const layer = Layer.effect(AutoModelFeedback, make);
