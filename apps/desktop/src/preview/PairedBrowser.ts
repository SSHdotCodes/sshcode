import { DEFAULT_BROWSER_PROFILE_ID, INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import {
  browserPeerAccount,
  BrowserPeer,
  vaultServiceName,
  type ProfileCookie,
  type BrowserProfilePort,
} from "@t3tools/shared/browserPeer";
import type { Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";

export function ownerProfile(
  localId: string,
  scope: string,
  named: boolean,
  saved: readonly string[],
): string | undefined {
  if (!localId || localId === "shared") return;
  if (!named) return scope === localId ? DEFAULT_BROWSER_PROFILE_ID : undefined;
  try {
    const pair: unknown = JSON.parse(scope);
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair[0] === localId &&
      typeof pair[1] === "string" &&
      pair[1] !== DEFAULT_BROWSER_PROFILE_ID &&
      pair[1] !== INCOGNITO_BROWSER_PROFILE_ID &&
      saved.includes(pair[1])
    )
      return pair[1];
  } catch {
    return;
  }
}

export const desktopProfilePort = (
  cookies: Pick<Session["cookies"], "get" | "set" | "flushStore">,
): BrowserProfilePort => ({
  read: async () =>
    (await cookies.get({})).flatMap((c): ProfileCookie[] => {
      if (!c.domain || !c.path) return [];
      return [
        {
          domain: c.hostOnly ? c.domain.replace(/^\./, "") : c.domain,
          name: c.name,
          path: c.path,
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          sameSite:
            c.sameSite === "no_restriction" ? "None" : c.sameSite === "strict" ? "Strict" : "Lax",
          value: c.value,
          expires: c.session ? -1 : (c.expirationDate ?? -1),
        },
      ];
    }),
  apply: async (remove, put) => {
    const set = (c: ProfileCookie, erase: boolean) =>
      cookies.set({
        url: "https://" + c.domain.replace(/^\./, "") + "/",
        name: c.name,
        path: c.path,
        // Supplying domain for a host-only cookie would grant it to subdomains.
        ...(c.domain.startsWith(".") ? { domain: c.domain } : {}),
        secure: true,
        httpOnly: c.httpOnly,
        sameSite:
          c.sameSite === "None" ? "no_restriction" : c.sameSite === "Strict" ? "strict" : "lax",
        value: erase ? "" : c.value,
        expirationDate: erase ? 1 : c.expires,
      });
    for (const c of remove) await set(c, true);
    for (const c of put) await set(c, false);
    await cookies.flushStore();
  },
  flush: () => cookies.flushStore(),
});

/** The wizard registers a new named profile only after the import succeeds. */
export function pairedSessions(peer: Pick<BrowserPeer, "attach" | "update">) {
  const bindings = new Map<string, string>();
  const pending = new Map<string, { local: string; scope: string; session: Session }>();
  const flush = new WeakMap<Session, () => Promise<void>>();
  const bind = async (partition: string, profile: string, session: Session) => {
    const port = desktopProfilePort(session.cookies);
    const attached = peer.attach(profile, port);
    bindings.set(partition, profile);
    flush.set(session, () => peer.update(profile, port));
    session.cookies.on("changed", (_event, cookie) => {
      if (cookie.secure && !cookie.session) attached.changed();
    });
    await attached.ready;
  };
  return {
    async attach(
      partition: string,
      local: string,
      scope: string,
      named: boolean,
      session: Session,
      saved: readonly string[],
    ) {
      const profile = ownerProfile(local, scope, named, saved);
      if (profile) await bind(partition, profile, session);
      else if (named) pending.set(partition, { local, scope, session });
    },
    async profilesSaved(saved: readonly string[]) {
      for (const [partition, { local, scope, session }] of pending) {
        const profile = ownerProfile(local, scope, true, saved);
        if (!profile) continue;
        pending.delete(partition);
        await bind(partition, profile, session);
        await flush.get(session)?.();
      }
    },
    async flushImported(session: Session) {
      await flush.get(session)?.();
    },
    async clear(partition: string) {
      pending.delete(partition);
      const id = bindings.get(partition);
      if (id) await peer.update(id, null);
    },
  };
}

export const make = Effect.gen(function* () {
  const env = yield* Effect.serviceOption(DesktopEnvironment.DesktopEnvironment);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const settings = yield* Effect.serviceOption(DesktopClientSettings.DesktopClientSettings);
  if (Option.isNone(env) || Option.isNone(fs)) return;
  const { path, stateDir, platform, homeDirectory, isPackaged, isDevelopment } = env.value;
  if (
    !isPackaged ||
    isDevelopment ||
    platform !== "darwin" ||
    stateDir !== path.join(homeDirectory, ".t3", "userdata")
  )
    return;
  const peer = new BrowserPeer(stateDir, "Mac", async () => {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return new AsyncEntry(vaultServiceName(stateDir), browserPeerAccount).getPassword();
  });
  const sessions = pairedSessions(peer);
  return {
    attach: (partition: string, scope: string, named: boolean, session: Session) =>
      Effect.gen(function* () {
        if (scope === "shared") return;
        const local = (yield* fs.value.readFileString(
          path.join(stateDir, "environment-id"),
        )).trim();
        const saved =
          named && Option.isSome(settings)
            ? Option.getOrUndefined(yield* settings.value.get)?.browserProfiles
            : [];
        yield* Effect.promise(() =>
          sessions.attach(
            partition,
            local,
            scope,
            named,
            session,
            saved?.filter((p) => p.kind === "persistent").map((p) => p.id) ?? [],
          ),
        );
      }).pipe(Effect.ignore),
    profilesSaved: (ids: readonly string[]) => Effect.promise(() => sessions.profilesSaved(ids)),
    flushImported: (session: Session) => Effect.promise(() => sessions.flushImported(session)),
    clear: (partition: string) => Effect.promise(() => sessions.clear(partition)),
  };
});
