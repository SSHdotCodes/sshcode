// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { UnarchiveButton } from "./UnarchiveButton";

it("sends one unarchive however fast it is clicked, and offers it again only after a failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const answers: Array<(done: boolean) => void> = [];
  const unarchive = vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve)));
  await act(async () => root.render(<UnarchiveButton unarchive={unarchive} />));
  const button = () => host.querySelector("button")!;
  const click = () => act(async () => button().click());

  await click();
  await click();
  expect(unarchive).toHaveBeenCalledOnce();

  await act(async () => answers[0]!(false));
  await click();
  expect(unarchive).toHaveBeenCalledTimes(2);

  await act(async () => answers[1]!(true));
  await click();
  expect(unarchive).toHaveBeenCalledTimes(2);

  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
