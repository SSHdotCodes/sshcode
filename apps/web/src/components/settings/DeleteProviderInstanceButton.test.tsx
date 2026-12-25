// @vitest-environment jsdom
import { ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: confirm }));

import { DeleteProviderInstanceButton } from "./ProviderInstanceCard";

it("deletes a provider only after the question is answered with yes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onDelete = vi.fn();
  await act(async () =>
    root.render(
      <DeleteProviderInstanceButton
        instanceId={ProviderInstanceId.make("codex_work")}
        name="Codex Work"
        disabled={false}
        onDelete={onDelete}
      />,
    ),
  );
  const button = host.querySelector("button")!;

  confirm.mockResolvedValueOnce(false);
  await act(async () => button.click());
  expect(confirm.mock.lastCall?.[0]).toContain("Delete Codex Work?");
  expect(onDelete).not.toHaveBeenCalled();

  confirm.mockResolvedValueOnce(true);
  await act(async () => button.click());
  expect(onDelete).toHaveBeenCalledOnce();

  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
