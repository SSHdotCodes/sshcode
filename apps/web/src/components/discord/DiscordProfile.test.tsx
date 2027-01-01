import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../settings/settingsLayout", () => ({
  SettingsRow: ({ control }: { control?: ReactNode }) => <div>{control}</div>,
}));

const resizeProfileMock = vi.fn<(file: File) => Promise<string>>();
vi.mock("./profileImage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./profileImage")>()),
  resizeProfile: (file: File) => resizeProfileMock(file),
}));

import { DiscordProfileSetting } from "./DiscordProfile";

let renderer: ReactTestRenderer | undefined;
const storageMap = new Map<string, string>();
const validPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  storageMap.clear();
  resizeProfileMock.mockReset();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => void storageMap.set(key, value),
    removeItem: (key: string) => void storageMap.delete(key),
  });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe("DiscordProfileSetting", () => {
  it("labels Remove in sentence case and clears any upload error when removing", async () => {
    storageMap.set("sshcode.discord-profile.v1", validPng);
    resizeProfileMock.mockRejectedValueOnce(new Error("Choose a PNG, JPEG or WebP under 10 MB."));

    await act(async () => {
      renderer = create(<DiscordProfileSetting />);
    });

    const input = renderer!.root.findByProps({ "aria-label": "Choose profile picture" });
    await act(async () => {
      input.props.onChange({
        target: { files: [new File(["x"], "bad.gif", { type: "image/gif" })], value: "bad.gif" },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toContain("PNG");

    const removeButton = renderer!.root.find(
      (node) => node.type === "button" && node.children.join("") === "Remove",
    );
    await act(async () => {
      removeButton.props.onClick();
    });

    expect(renderer!.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(storageMap.has("sshcode.discord-profile.v1")).toBe(false);
  });
});
