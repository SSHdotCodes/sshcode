import { DesktopServerTroubleSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopServerWatch from "../../backend/DesktopServerWatch.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getServerTrouble = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SERVER_TROUBLE_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopServerTroubleSchema),
  handler: Effect.fn("desktop.ipc.serverTrouble.get")(function* () {
    return yield* (yield* DesktopServerWatch.DesktopServerWatch).trouble;
  }),
});

export const restartServer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESTART_SERVER_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.serverTrouble.restart")(function* () {
    yield* (yield* DesktopServerWatch.DesktopServerWatch).restart;
  }),
});
