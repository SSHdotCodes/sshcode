import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId, type ThreadAppearanceCommand } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import {
  createUseThreadAppearance,
  createPictureColorAtom,
  resolveThreadAppearance,
  thumbnailPictureColor,
} from "./threadAppearance.ts";

it("resolves picture precedence and independent background settings", () => {
  const detectedPicture = { assetId: "logo", mimeType: "image/svg+xml", color: "#0033ff" } as const;
  const chosen = { kind: "image", assetId: "chosen", mimeType: "image/png" } as const;
  const url = "https://tower.example/api/assets/signed";
  expect(resolveThreadAppearance({}, null)).toEqual({
    picture: { kind: "topic" },
    background: { effect: "auto", color: "auto" },
  });
  expect(resolveThreadAppearance({ detectedPicture }, url).picture).toEqual({
    kind: "image",
    ...detectedPicture,
    url,
  });
  expect(
    resolveThreadAppearance({ detectedPicture, appearance: { picture: chosen } }, url).picture,
  ).toEqual({ ...chosen, url });
  for (const kind of ["none", "topic"] as const) {
    expect(
      resolveThreadAppearance(
        {
          detectedPicture,
          appearance: { picture: { kind }, background: { effect: "glyphs", color: "auto" } },
        },
        null,
      ),
    ).toEqual({ picture: { kind }, background: { effect: "glyphs", color: "auto" } });
  }
});

it("binds Tower image URLs, sampled colors and upload commands to the same environment", async () => {
  const environmentId = EnvironmentId.make("tower");
  const threadId = ThreadId.make("tracker");
  const sent: ThreadAppearanceCommand[] = [];
  const useAppearance = createUseThreadAppearance({
    useShell: () => ({
      appearance: { picture: { kind: "image", assetId: "choice", mimeType: "image/gif" } },
    }),
    usePictureUrl(env, resource) {
      expect(env).toBe(environmentId);
      return "https://tower.example/api/assets/" + resource?.attachmentId;
    },
    usePictureColor: () => "#0088cc",
    useCanEdit: () => true,
    useCommand: () => async (target) => {
      expect(target.environmentId).toBe(environmentId);
      sent.push(target.input);
    },
    newId: () => "edit",
  });
  const chat = useAppearance(environmentId, threadId);
  expect(chat.rowAuraProps).toEqual({
    effectSetting: "auto",
    color: "#0088cc",
    picture: "https://tower.example/api/assets/choice",
  });
  await chat.setThreadPicture({ kind: "upload", file: new Blob(["image"]) });
  await chat.clearThreadPicture();
  await chat.setThreadBackground(null);
  expect(
    sent.map(({ threadId: id, ...cmd }) => {
      expect(id).toBe(threadId);
      return cmd;
    }),
  ).toEqual([
    { type: "picture", commandId: "edit", picture: { kind: "upload", base64: "aW1hZ2U=" } },
    { type: "picture", commandId: "edit", picture: null },
    { type: "background", commandId: "edit", background: null },
  ]);
});

it("samples a native thumbnail once across signed URLs and immutable revisions", async () => {
  const registry = AtomRegistry.make();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPguhPwHwAEYAI2triO9gAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  let samples = 0;
  const color = createPictureColorAtom(async () => {
    samples++;
    return thumbnailPictureColor(png);
  });
  try {
    for (const revision of ["first", "second"]) {
      const atom = color({
        assetId: "picture~" + "c".repeat(64) + "~" + revision,
        url: "https://tower.example/" + revision,
        mimeType: "image/png",
      });
      const stop = registry.mount(atom);
      try {
        const ready = new Promise<string>((resolve) => {
          registry.subscribe(
            atom,
            (value) => {
              if (value) resolve(value);
            },
            { immediate: true },
          );
        });
        expect(await ready).toBe("#0adc50");
      } finally {
        stop();
      }
    }
    expect(samples).toBe(1);
  } finally {
    registry.dispose();
  }
});
