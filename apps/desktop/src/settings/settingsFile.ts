import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

type Document = Readonly<Record<string, unknown>>;

const DocumentSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeDocumentJson = Schema.decodeUnknownOption(fromLenientJson(DocumentSchema));
const decodeDocument = Schema.decodeUnknownOption(DocumentSchema);
const encodeDocumentJson = Schema.encodeSync(Schema.fromJsonString(DocumentSchema));

export interface SettingsFile<A> {
  readonly path: string;
  /** Reads the settings, in which every one of them may be missing. */
  readonly decode: (document: Document) => Option.Option<A>;
}

/** What had to be put right since the window last asked, one sentence for each file. */
export const SettingsRepairs = Context.Reference<Ref.Ref<ReadonlyArray<string>>>(
  "@t3tools/desktop/settings/SettingsRepairs",
  { defaultValue: () => Ref.makeUnsafe<ReadonlyArray<string>>([]) },
);

// Older builds wrapped the client's settings in `settings`.
const parse = (raw: string): Option.Option<Document> =>
  Option.flatMap(decodeDocumentJson(raw), (document) =>
    Object.hasOwn(document, "settings") ? decodeDocument(document.settings) : Option.some(document),
  );

const lastGoodPath = (path: Path.Path, settingsPath: string) =>
  path.join(path.dirname(settingsPath), `${path.basename(settingsPath, ".json")}.last-good.json`);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isSymlink = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.readLink(filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const writePrivately = Effect.fnUntraced(function* (filePath: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* writeFileStringAtomically({ filePath, contents });
  yield* fileSystem.chmod(filePath, 0o600).pipe(Effect.ignore);
});

/**
 * Keeps a copy of good settings beside their file. Every save must do this too: an older copy
 * could bring back something the user has turned off since, such as access from the network.
 */
export const keepLastGood = Effect.fnUntraced(function* (settingsPath: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const copy = lastGoodPath(yield* Path.Path, settingsPath);
  const linked = yield* isSymlink(fileSystem, copy);
  if (linked) {
    yield* fileSystem.remove(copy, { force: true }).pipe(Effect.ignore);
  }
  const previous = linked
    ? null
    : yield* fileSystem.readFileString(copy).pipe(Effect.orElseSucceed(() => null));
  if (previous === contents) return;
  yield* writePrivately(copy, contents).pipe(
    Effect.catch((cause) =>
      // Remove any stale backup on write failure so an older copy cannot bring back turned-off settings.
      fileSystem
        .remove(copy, { force: true })
        .pipe(
          Effect.ignore,
          Effect.andThen(Effect.logWarning("Could not copy the good settings.", cause)),
        ),
    ),
    Effect.annotateLogs({ settingsPath }),
  );
});

/**
 * Puts a damaged settings file right: what can still be read stays, the rest comes from the last
 * good copy or goes back to its default. The damaged file is kept beside it.
 */
export const repairSettingsFile = Effect.fn("desktop.repairSettingsFile")(function* <A>(
  file: SettingsFile<A>,
  document: Option.Option<Document>,
): Effect.fn.Return<Option.Option<A>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readable = (document: Document) =>
    Object.fromEntries(
      Object.entries(document).filter(
        ([key, value]) => !FORBIDDEN_KEYS.has(key) && Option.isSome(file.decode({ [key]: value })),
      ),
    );
  const copy = lastGoodPath(path, file.path);
  const lastGood = (yield* isSymlink(fileSystem, copy))
    ? Option.none<Document>()
    : yield* fileSystem.readFileString(copy).pipe(
        Effect.map(parse),
        Effect.orElseSucceed(() => Option.none<Document>()),
        Effect.map(Option.map(readable)),
      );
  const intact = Option.map(document, readable);
  // All of a file that is no settings at all, or only what is unreadable in one that is.
  const recovered = Object.fromEntries(
    Object.entries(Option.getOrElse(lastGood, () => ({}))).filter(
      ([key]) =>
        Option.isNone(document) ||
        (Object.hasOwn(document.value, key) &&
          !Object.hasOwn(
            Option.getOrElse(intact, () => ({})),
            key,
          )),
    ),
  );
  const kept: Document = { ...recovered, ...Option.getOrElse(intact, () => ({})) };

  const repaired = file.decode(kept);
  const contents = `${encodeDocumentJson(kept)}\n`;
  const time = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
  const damagedPath = path.join(
    path.dirname(file.path),
    `${path.basename(file.path, ".json")}.damaged-${time}.json`,
  );
  // The settings are only written over once the damaged file is safe; one that may not be read
  // can still be moved.
  yield* fileSystem.copyFile(file.path, damagedPath).pipe(
    Effect.catch(() => fileSystem.rename(file.path, damagedPath)),
    Effect.andThen(fileSystem.chmod(damagedPath, 0o600).pipe(Effect.ignore)),
    Effect.andThen(writePrivately(file.path, contents)),
    Effect.andThen(Option.isSome(repaired) ? keepLastGood(file.path, contents) : Effect.void),
    Effect.catch((cause) => Effect.logWarning("Could not put a settings file right.", cause)),
    Effect.annotateLogs({ settingsPath: file.path }),
  );
  yield* Effect.logWarning("A settings file was damaged.").pipe(
    Effect.annotateLogs({ settingsPath: file.path, damagedPath }),
  );
  yield* Ref.update(yield* SettingsRepairs, (repairs) => [
    ...repairs,
    `${
      Object.keys(recovered).length > 0
        ? "The last good copy was used for them."
        : "They are back to their defaults."
    } The damaged file is kept as ${damagedPath}.`,
  ]);
  return repaired;
});

/** Reads a settings file, puts it right when it is damaged, and keeps a copy of a good one. */
export const readSettingsFile = Effect.fn("desktop.readSettingsFile")(function* <A>(
  file: SettingsFile<A>,
): Effect.fn.Return<
  Option.Option<A>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFileString(file.path);
  const document = parse(raw);
  const settings = Option.flatMap(document, file.decode);
  if (Option.isNone(settings)) return yield* repairSettingsFile(file, document);

  yield* keepLastGood(file.path, raw);
  return settings;
});
