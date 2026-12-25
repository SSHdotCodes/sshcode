import type { IpcRenderer } from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { plainInvokeMessage, plainIpcRenderer } from "./plainInvoke.ts";

const remote = (text: string) => `Error invoking remote method 'desktop:pick-folder': ${text}`;

describe("plainInvokeMessage", () => {
  it.each([
    [remote("DesktopUpdateError: The disk is full."), "The disk is full."],
    [remote("Error: DesktopUpdateError: The disk is full."), "The disk is full."],
    [
      remote("Error: Turn it on in System Settings: Privacy."),
      "Turn it on in System Settings: Privacy.",
    ],
    ["The disk is full.", "The disk is full."],
  ])("%s", (message, words) => {
    expect(plainInvokeMessage(message)).toBe(words);
  });

  it("does not show what the JavaScript engine or an older app says", () => {
    expect(plainInvokeMessage(remote("TypeError: Cannot read properties of undefined"))).toBe(
      "Something in SSHCode went wrong. Try again, or reload the window.",
    );
    expect(
      plainInvokeMessage(remote("Error: No handler registered for 'desktop:pick-folder'")),
    ).toBe("This SSHCode app cannot do that yet. Quit SSHCode and open it again.");
  });
});

describe("plainIpcRenderer", () => {
  it("passes answers through and rewords only failures", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce("folder")
      .mockRejectedValueOnce(new Error(remote("PickFolderError: No folder was picked.")));
    const listen = vi.fn();
    const ipc = plainIpcRenderer({
      invoke,
      on: listen,
      removeListener: listen,
      send: listen,
      sendSync: listen,
    } as unknown as IpcRenderer);
    await expect(ipc.invoke("desktop:pick-folder", 1)).resolves.toBe("folder");
    expect(invoke).toHaveBeenCalledWith("desktop:pick-folder", 1);
    await expect(ipc.invoke("desktop:pick-folder")).rejects.toThrow(/^No folder was picked\.$/);
  });
});
