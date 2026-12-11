import { useAtomValue } from "@effect/atom-react";
import {
  createPictureColorAtom,
  createUseThreadAppearance,
} from "@t3tools/client-runtime/state/thread-appearance";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useThreadShell } from "./entities";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { useAssetUrlState } from "../assets/assetUrls";
import { useEnvironmentObjectUrl } from "../assets/useEnvironmentObjectUrl";
import { randomUUID } from "../lib/utils";

import { vividColorFromRgba, vividColorFromSvgText } from "@t3tools/shared/sessionBoxes";
import { environmentFetch } from "../lib/environmentFetch";

const pictureColor = createPictureColorAtom(async ({ url, mimeType }) => {
  const response = await environmentFetch(url);
  if (!response.ok) throw new Error("Could not read the chat picture.");
  if (mimeType === "image/svg+xml") return vividColorFromSvgText(await response.text());
  const objectUrl = URL.createObjectURL(await response.blob());
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(image, 0, 0, 32, 32);
    return vividColorFromRgba(context.getImageData(0, 0, 32, 32).data);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
});

export const useThreadAppearance = createUseThreadAppearance({
  usePictureColor: (source) => useAtomValue(pictureColor(source)),
  newId: randomUUID,
  useShell: useThreadShell,
  usePictureUrl(environmentId, resource) {
    const state = useAssetUrlState(environmentId, resource);
    return useEnvironmentObjectUrl(state._tag === "Success" ? state.url : null, resource?.mimeType)
      .url;
  },
  useCanEdit: (environmentId) =>
    useAtomValue(threadEnvironment.setAppearance.permissionAtom(environmentId)),
  useCommand() {
    const run = useAtomCommand(threadEnvironment.setAppearance);
    return async (target) => {
      const result = await run(target);
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    };
  },
});
