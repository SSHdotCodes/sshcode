import {
  INCOGNITO_BROWSER_PROFILE_ID,
  PREVIEW_URL_MAX_LENGTH,
  PREVIEW_FORM_RELOAD_CODE,
  PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

/** A profile-less agent tab uses its own throwaway context until a client reports profiles. */
export const isEphemeralServerTabSnapshot = (
  snapshot: Pick<PreviewSessionSnapshot, "runtime" | "automationOwner" | "profileId">,
): boolean =>
  snapshot.runtime === "server" &&
  (snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID ||
    (snapshot.automationOwner !== undefined && snapshot.profileId === undefined));

const canSave = (snapshot: PreviewSessionSnapshot) =>
  snapshot.runtime === "server" &&
  !isEphemeralServerTabSnapshot(snapshot) &&
  snapshot.profileId?.trim().toLowerCase() !== INCOGNITO_BROWSER_PROFILE_ID;

const Page = Schema.Struct({ url: Schema.String, manual: Schema.Boolean });
export type Page = typeof Page.Type;

const SENSITIVE_URL_PARAM_RE = /^(?:jwt|bearer|cookie|session(?:[-_]?id)?|sid)$/i;

const hasSensitiveUrlParam = (raw: string): boolean => {
  for (const part of raw.split(/[?&#]/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let key = part.slice(0, eq);
    try {
      key = decodeURIComponent(key.replace(/\+/g, " "));
    } catch {
      return true;
    }
    if (SENSITIVE_URL_PARAM_RE.test(key.trim())) return true;
  }
  return false;
};

export const savedPage = (url: string, manual: boolean): Page | null => {
  if (url.length > PREVIEW_URL_MAX_LENGTH || !/^https?:\/\//i.test(url) || !URL.canParse(url))
    return null;
  const parsed = new URL(url);
  // Never turn a redacted address or a truncated signed link into a different request.
  if (
    parsed.username ||
    parsed.password ||
    parsed.href !== url ||
    sanitizeDiagnosticText(url) !== url ||
    hasSensitiveUrlParam(parsed.search + parsed.hash)
  )
    return null;
  return { url, manual };
};

// An allowlist. Page titles, history, downloads, recording and reveal requests belong to one run.
const fields = PreviewSessionSnapshot.fields;
const SavedTab = Schema.Struct({
  threadId: fields.threadId,
  tabId: fields.tabId,
  profileId: fields.profileId,
  automationOwner: fields.automationOwner,
  reveal: fields.reveal,
  viewport: fields.viewport,
  colorScheme: fields.colorScheme,
  zoomFactor: fields.zoomFactor,
  updatedAt: fields.updatedAt,
  page: Schema.NullOr(Page),
});
const File = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), tabs: Schema.Array(SavedTab) }),
);
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.Int, tabs: Schema.Unknown })),
);
const decodeTabs = Schema.decodeUnknownEffect(Schema.Array(SavedTab));
const encode = Schema.encodeEffect(File);

export interface Session {
  readonly snapshot: PreviewSessionSnapshot;
  readonly page: Page | null;
}

const restore = ({ page, ...tab }: typeof SavedTab.Type): Session => {
  const safe = page && savedPage(page.url, page.manual);
  return {
    page: safe,
    snapshot: {
      ...tab,
      runtime: "server",
      canGoBack: false,
      canGoForward: false,
      navStatus: !safe
        ? { _tag: "Idle" }
        : safe.manual
          ? {
              _tag: "LoadFailed",
              url: safe.url,
              title: "",
              code: PREVIEW_FORM_RELOAD_CODE,
              description: "Reload this page yourself. Your form will not be sent again.",
            }
          : { _tag: "Success", url: safe.url, title: "" },
    },
  };
};

export class ServerBrowserTabs extends Context.Service<
  ServerBrowserTabs,
  {
    readonly load: Effect.Effect<ReadonlyArray<Session>>;
    readonly save: (sessions: Iterable<Session>) => Effect.Effect<void>;
  }
>()("t3/preview/ServerBrowserTabs") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  // Electron owns its native webviews and loads them itself, including background tabs.
  if (config.desktopBrowserFd !== undefined && config.desktopBrowserControlFd !== undefined)
    return ServerBrowserTabs.of({ load: Effect.succeed([]), save: () => Effect.void });
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const directory = path.join(config.stateDir, "server-browser");
  const file = path.join(directory, "tabs-v1.json");
  const temp = file + ".tmp";
  let previous: string | undefined;
  let newerVersion = false;
  let directoryReady = false;
  // The manager serializes writers. A killed writer leaves at most one private scratch file.
  const save = Effect.fnUntraced(
    function* (sessions: Iterable<Session>) {
      if (newerVersion) return;
      const tabs: Array<typeof SavedTab.Type> = [];
      for (const { snapshot, page } of sessions) {
        if (!canSave(snapshot)) continue;
        tabs.push({ ...snapshot, page });
      }
      if (!tabs.length && previous === undefined) return;
      const contents = yield* encode({ version: 1, tabs });
      if (contents === previous) return;
      if (!directoryReady) {
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        directoryReady = true;
      }
      yield* fs.writeFileString(temp, contents, { flag: "wx", mode: 0o600 });
      yield* fs.rename(temp, file);
      previous = contents;
    },
    Effect.catch(() =>
      Effect.gen(function* () {
        // Even a full disk must not resurrect a closed tab or replay an obsolete address.
        yield* fs.remove(temp, { force: true }).pipe(Effect.ignore);
        yield* fs.remove(file, { force: true }).pipe(Effect.ignore);
        previous = undefined;
        directoryReady = false;
        yield* Effect.logWarning("Could not save open browser tabs.");
      }),
    ),
  );

  const load = Effect.gen(function* () {
    yield* fs.remove(temp, { force: true }).pipe(Effect.ignore);
    if (!(yield* fs.exists(file))) return [];
    const contents = yield* fs.readFileString(file);
    const data = yield* decode(contents);
    if (data.version !== 1) {
      newerVersion = true;
      return [];
    }
    const tabs = yield* decodeTabs(data.tabs);
    previous = contents;
    if (!tabs.length) return [];
    // A restart can fall between an archive/delete committing and its cleanup effect.
    const rows = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in([...new Set(tabs.map((tab) => tab.threadId))])}
        AND archived_at IS NULL AND deleted_at IS NULL
    `;
    const live = new Set(rows.map((row) => row.thread_id));
    const sessions = tabs
      .filter((tab) => live.has(tab.threadId))
      .map(restore)
      .filter(({ snapshot }) => canSave(snapshot));
    yield* save(sessions);
    return sessions;
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not restore open browser tabs.").pipe(Effect.as([])),
    ),
  );
  return ServerBrowserTabs.of({ load, save });
});

export const layer = Layer.effect(ServerBrowserTabs, make);
