import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const ChatRef = Schema.Struct({ environmentId: Schema.String, threadId: Schema.String });

/** Only the app's own pages can ask: a preview tab, an agent or a web page has no way to. */
export const openChatWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_CHAT_WINDOW_CHANNEL,
  callers: DesktopIpc.ANY_APP_WINDOW,
  payload: Schema.Struct({ chat: ChatRef, existingOnly: Schema.optionalKey(Schema.Boolean) }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.chatWindows.open")(function* ({ chat, existingOnly }) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const state = yield* DesktopState.DesktopState;
    if (yield* Ref.get(state.quitting)) return false;
    return yield* desktopWindow.chatWindows.open(chat, { existingOnly: existingOnly ?? false });
  }),
});

export const listChatWindows = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_CHAT_WINDOWS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.Struct({ ...ChatRef.fields, focused: Schema.Boolean })),
  handler: Effect.fn("desktop.ipc.chatWindows.list")(function* (_input, event) {
    const { chatWindows } = yield* DesktopWindow.DesktopWindow;
    return yield* chatWindows.listFor(event);
  }),
});

export const openInMainWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_IN_MAIN_WINDOW_CHANNEL,
  callers: DesktopIpc.CHAT_WINDOWS_ONLY,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.chatWindows.openInMainWindow")(function* (path) {
    const { chatWindows } = yield* DesktopWindow.DesktopWindow;
    yield* chatWindows.openInMain(path);
  }),
});

export const getKeepOnTop = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CHAT_WINDOW_KEEP_ON_TOP_CHANNEL,
  callers: DesktopIpc.CHAT_WINDOWS_ONLY,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.chatWindows.getKeepOnTop")(function* (_input, event) {
    const { chatWindows } = yield* DesktopWindow.DesktopWindow;
    return chatWindows.keepOnTop(event);
  }),
});

export const setKeepOnTop = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CHAT_WINDOW_KEEP_ON_TOP_CHANNEL,
  callers: DesktopIpc.CHAT_WINDOWS_ONLY,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.chatWindows.setKeepOnTop")(function* (keepOnTop, event) {
    const { chatWindows } = yield* DesktopWindow.DesktopWindow;
    chatWindows.setKeepOnTop(event, keepOnTop);
  }),
});
