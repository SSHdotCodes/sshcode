import { MAC_ONLY_SETTINGS } from "@t3tools/client-runtime/mac-only-settings";
import { expect, it } from "vite-plus/test";

import { SETTINGS_SEARCH_ITEMS, SETTINGS_SECTION_LABELS } from "./settingsSearch";

// The phone sends people to these pages by name.
it("names every setting the phone points to as this app does, on the page that has it", () => {
  const here = new Set(
    SETTINGS_SEARCH_ITEMS.map((item) => SETTINGS_SECTION_LABELS[item.to] + " > " + item.title),
  );
  const missing = MAC_ONLY_SETTINGS.flatMap(({ page, settings }) =>
    settings.map((title) => page + " > " + title),
  ).filter((path) => !here.has(path));
  expect(missing).toEqual([]);
});
