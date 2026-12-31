// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { usePrivacyLabel } from "./usePrivacyMode";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  persistClientSettingsPatch,
  useClientSettings,
} from "./useSettings";

it("draws a link or a row again only when the setting it asked for changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __resetClientSettingsPersistenceForTests();
  const settings = { ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: false };
  __setClientSettingsForTests(settings);
  const link = vi.fn();
  const pair = vi.fn();
  function Link() {
    link();
    return usePrivacyLabel()("Site", "https://one.test", "https://one.test");
  }
  function Pair() {
    pair();
    // Builds a new object every time it is asked.
    const picked = useClientSettings(({ wordWrap, confirmThreadDelete }) => ({
      wordWrap,
      confirmThreadDelete,
    }));
    return `${picked.wordWrap}/${picked.confirmThreadDelete}`;
  }
  const save = (patch: Parameters<typeof persistClientSettingsPatch>[0]) =>
    act(async () => void (await persistClientSettingsPatch(patch, async () => undefined)));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        <>
          <Link />|<Pair />
        </>,
      ),
    );
    expect(host.textContent).toBe(
      `https://one.test|${settings.wordWrap}/${settings.confirmThreadDelete}`,
    );
    const first = link.mock.calls.length;
    const confirmThreadDelete = !settings.confirmThreadDelete;
    await save({ confirmThreadDelete });
    expect(link).toHaveBeenCalledTimes(first);
    expect(host.textContent).toBe(`https://one.test|${settings.wordWrap}/${confirmThreadDelete}`);
    await save({ screenRecordingPrivacy: true });
    expect(host.textContent).not.toContain("one.test");
    expect(pair.mock.calls.length).toBeLessThan(8);
  } finally {
    act(() => root.unmount());
    __resetClientSettingsPersistenceForTests();
    vi.unstubAllGlobals();
  }
});
