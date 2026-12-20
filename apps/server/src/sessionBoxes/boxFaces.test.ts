import { describe, expect, it } from "vite-plus/test";

import { faceFromPick, titleAppearance, titlePictures } from "./boxFaces.ts";
import { TITLE_COLORS, TITLE_EFFECTS } from "@t3tools/shared/titleLook";

describe("box faces", () => {
  it("keeps the old icon and ignores absent, malformed or unsupported codes", () => {
    for (const token of [
      "mobile",
      "mobile/",
      "mobile/XX",
      "mobile/TW/RE",
      "mobile/#ffeeff",
      "mobile/blue",
    ]) {
      expect(titleAppearance(token)).toEqual({ face: "topic-mobile", look: undefined });
    }
    expect(titleAppearance("unknown/TW")).toEqual({ face: null, look: undefined });
    expect(titleAppearance("mobile-2/tw")).toEqual({ face: "topic-mobile-2", look: "TW" });
    for (const color of Object.keys(TITLE_COLORS)) {
      for (const effect of Object.keys(TITLE_EFFECTS)) {
        expect(titleAppearance("mobile/" + color + effect).look).toBe(color + effect);
      }
    }
  });
  it("offers every topic's pictures and reads a reply's pick back", () => {
    const pictures = titlePictures();
    expect(pictures.length).toBe(28);
    expect(pictures[0]?.pictures[0]?.id).toBe("app");
    expect(faceFromPick("mobile")).toBe("topic-mobile");
    expect(faceFromPick(" topic-cleanup ")).toBe("topic-cleanup");
    expect(faceFromPick("unknown-2")).toBeNull();
    expect(faceFromPick("mobile-99")).toBeNull();
    expect(faceFromPick("")).toBeNull();
  });
});
