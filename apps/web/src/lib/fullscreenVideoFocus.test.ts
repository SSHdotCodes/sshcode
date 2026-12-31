// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";
import { installFullscreenVideoFocus } from "./fullscreenVideoFocus";

it("returns focus to playback until Tab, and leaves the keyboard alone after exit", () => {
  const video = document.body.appendChild(document.createElement("video"));
  video.controls = true;
  video.tabIndex = 0;
  const other = document.body.appendChild(document.createElement("button"));
  const change = (value: HTMLVideoElement | null) => {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value });
    document.dispatchEvent(new Event("fullscreenchange"));
  };
  const remove = installFullscreenVideoFocus();
  try {
    other.focus();
    change(video);
    expect(document.activeElement).toBe(video);
    other.focus();
    video.dispatchEvent(new Event("seeked"));
    expect(document.activeElement).toBe(video);
    video.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    other.focus();
    video.dispatchEvent(new Event("play"));
    expect(document.activeElement).toBe(other);
    change(null);
    change(video);
    expect(document.activeElement).toBe(video);
    change(null);
    other.focus();
    video.dispatchEvent(new Event("pause"));
    expect(document.activeElement).toBe(other);
  } finally {
    remove();
    Reflect.deleteProperty(document, "fullscreenElement");
    video.remove();
    other.remove();
  }
});
