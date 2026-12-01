import { describe, expect, it } from "vite-plus/test";

import { peerModelLooksPrivate, peerModelNames } from "./peerModelName.ts";

describe("peer model names", () => {
  it("shows ordinary model names and hides ones that read like private endpoints", () => {
    for (const name of ["Claude Opus 5.5", "GPT-6.1 Terra", "deepseek-flash", "Kimi K3"])
      expect(peerModelLooksPrivate(name)).toBe(false);
    for (const name of [
      "user@tower",
      "http://tower:8080/v1",
      "tower.local",
      "box.tailnet.ts.net",
      "C:\\models\\local",
      '{"model":"x"}',
    ])
      expect(peerModelLooksPrivate(name)).toBe(true);
  });

  it("lists each model by id and name, skipping private-looking ones", () => {
    const names = peerModelNames([
      {
        models: [
          { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { slug: "local-box", name: "user@tower" },
        ],
      },
    ]);
    expect([...names]).toEqual([
      ["claude-opus-5-5", "Claude Opus 5.5"],
      ["claude opus 5.5", "Claude Opus 5.5"],
    ]);
  });
});
