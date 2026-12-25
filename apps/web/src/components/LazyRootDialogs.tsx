import { useAtomValue } from "@effect/atom-react";
import { type ComponentType, lazy, Suspense, useEffect } from "react";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { trackRequiredChunkLoad } from "../lib/chunkReloadGuard";
import { lazyChunk } from "../lib/lazyWithPreload";
import { useBroadcastRequest } from "../state/broadcast";
import { mcpSetupRequestAtom } from "./mcp/mcpSetupState";

const LazyCustomSnoozeDialog = lazyChunk(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyBroadcastDialog = lazyChunk(() =>
  import("./broadcast/BroadcastDialog").then((module) => ({ default: module.BroadcastDialog })),
);
const LazyUseInAnotherAppDialog = lazyChunk(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);

/**
 * A dialog host that is mounted all along and waits for its request in a store. It is its own
 * chunk, fetched once the app is on screen instead of before; a request made meanwhile waits
 * in the store.
 */
function deferred(load: () => Promise<ComponentType>) {
  // Tried again until it arrives: a server that restarts just then must not take the app down.
  const arrive = (): Promise<ComponentType> =>
    trackRequiredChunkLoad(load).catch(() =>
      new Promise((resolve) => setTimeout(resolve, 5_000)).then(arrive),
    );
  const Host = lazy(() => arrive().then((component) => ({ default: component })));
  return function DeferredHost() {
    return (
      <Suspense fallback={null}>
        <Host />
      </Suspense>
    );
  };
}

export const RemoteLinkInviteDialogHost = deferred(() =>
  import("./chat/RemoteLinkInviteDialog").then((module) => module.RemoteLinkInviteDialogHost),
);
export const BotDialogsHost = deferred(() =>
  import("./bots/SendToBotDialog").then((module) => module.BotDialogsHost),
);
export const RelayClientInstallDialog = deferred(() =>
  import("./cloud/RelayClientInstallDialog").then((module) => module.RelayClientInstallDialog),
);

const DeferredConnectOnboardingDialog = deferred(() =>
  import("./cloud/ConnectOnboardingDialog").then((module) => module.ConnectOnboardingDialog),
);
/** Nothing to fetch in a build without T3 Connect. */
export function ConnectOnboardingDialog() {
  return hasCloudPublicConfig() ? <DeferredConnectOnboardingDialog /> : null;
}

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyCustomSnoozeDialog />
    </Suspense>
  );
}

/** Hosted once at the root: Cmd-K, a chat's menus and its subagents list all open it. */
export function BroadcastDialogHost() {
  const isOpen = useBroadcastRequest((state) => state.request !== null);
  if (!isOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyBroadcastDialog />
    </Suspense>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpSetupRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}
