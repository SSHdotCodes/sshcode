import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as BrowserSession from "../../preview/BrowserSession.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import { SettingsRepairs } from "../../settings/settingsFile.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLIENT_SETTINGS_CHANNEL,
  callers: DesktopIpc.ANY_APP_WINDOW,
  payload: Schema.Void,
  result: Schema.NullOr(ClientSettingsSchema),
  handler: Effect.fn("desktop.ipc.clientSettings.get")(function* () {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    return Option.getOrNull(yield* clientSettings.get);
  }),
});

export const setClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_SETTINGS_CHANNEL,
  callers: DesktopIpc.ANY_APP_WINDOW,
  payload: ClientSettingsSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clientSettings.set")(function* (settings) {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
    yield* clientSettings.set(settings);
    const browser = yield* Effect.serviceOption(BrowserSession.BrowserSession);
    if (Option.isSome(browser) && browser.value.profilesSaved) {
      yield* browser.value.profilesSaved(
        settings.browserProfiles.filter((p) => p.kind === "persistent").map((p) => p.id),
      );
    }
    yield* snapShot.configure(settings);
  }),
});

export const takeSettingsRepairs = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TAKE_SETTINGS_REPAIRS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.clientSettings.takeRepairs")(function* () {
    return yield* Ref.getAndSet(yield* SettingsRepairs, []);
  }),
});
