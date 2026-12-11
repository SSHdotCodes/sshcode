import { useAtomValue } from "@effect/atom-react";
import {
  createPictureColorAtom,
  createUseThreadAppearance,
  thumbnailPictureColor,
} from "@t3tools/client-runtime/state/thread-appearance";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useThreadShell } from "./entities";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { useAssetUrl } from "./assets";
import { useEnvironmentFile } from "../lib/useEnvironmentFile";
import { uuidv4 as randomUUID } from "../lib/uuid";

import { vividColorFromSvgText } from "@t3tools/shared/sessionBoxes";
import { environmentFetch } from "../lib/environmentFetch";

const pictureColor = createPictureColorAtom(async ({ url, mimeType }) => {
  const { File } = await import("expo-file-system");
  if (mimeType === "image/svg+xml") {
    if (url.startsWith("file:")) return vividColorFromSvgText(await new File(url).text());
    const response = await environmentFetch(url);
    if (!response.ok) throw new Error("Could not read the chat picture.");
    return vividColorFromSvgText(await response.text());
  }
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  const context = ImageManipulator.manipulate(url);
  try {
    const image = await context.resize({ width: 32, height: 32 }).renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.PNG });
      const file = new File(saved.uri);
      try {
        return await thumbnailPictureColor(await file.bytes());
      } finally {
        file.delete();
      }
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
});

export const useThreadAppearance = createUseThreadAppearance({
  usePictureColor: (source) => useAtomValue(pictureColor(source)),
  newId: randomUUID,
  useShell: useThreadShell,
  usePictureUrl(environmentId, resource) {
    const url = useAssetUrl(environmentId, resource);
    return useEnvironmentFile(url, resource).uri;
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
