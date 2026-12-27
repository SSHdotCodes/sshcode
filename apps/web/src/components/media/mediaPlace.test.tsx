// @vitest-environment jsdom

import { Activity, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { MediaAudioPlayer } from "./MediaAudioPlayer";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

const download = vi.hoisted(() => vi.fn());
vi.mock("~/lib/environmentFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/environmentFetch")>()),
  environmentFetch: download,
  isEncryptedEnvironmentUrl: (url: string) => url.startsWith("https://encrypted/"),
}));

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  // Plays and loads nothing, but reports the state and events a browser does.
  let ready = new WeakSet<HTMLMediaElement>();
  let going = new WeakSet<HTMLMediaElement>();
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, "readyState", "get").mockImplementation(function (this: HTMLMediaElement) {
    return ready.has(this) ? 4 : 0;
  });
  vi.spyOn(media, "duration", "get").mockReturnValue(100);
  vi.spyOn(media, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
    return !going.has(this);
  });
  vi.spyOn(media, "play").mockImplementation(async function (this: HTMLMediaElement) {
    going.add(this);
    this.dispatchEvent(new Event("play"));
  });
  vi.spyOn(media, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (!going.has(this)) return;
    going.delete(this);
    this.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(media, "load").mockImplementation(function (this: HTMLMediaElement) {
    ready.delete(this);
    going.delete(this);
    this.currentTime = 0;
    for (const event of ["emptied", "timeupdate"]) this.dispatchEvent(new Event(event));
    ready.add(this);
    this.dispatchEvent(new Event("loadedmetadata"));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const audio = (name: string, src: string, shown = true) => (
  <Activity key={name} mode={shown ? "visible" : "hidden"}>
    <MediaAudioPlayer src={src} label={name} actionsSource={{ kind: "audio", name, src }} />
  </Activity>
);
const element = (index = 0) =>
  container.querySelectorAll<HTMLMediaElement>("audio, video").item(index);
const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const load = () => act(async () => element().load());
const goTo = (time: number) =>
  act(async () => {
    element().currentTime = time;
    element().dispatchEvent(new Event("timeupdate"));
  });

it("goes on where a recording was when its link is renewed", async () => {
  await act(async () => root.render(audio("Rain", "https://example.com/1.mp3")));
  await load();
  await act(async () => button("Play Rain")!.click());
  await goTo(42);
  await act(async () => root.render(audio("Rain", "https://example.com/2.mp3")));
  // The browser loads the new link and stops, without saying that it paused.
  await load();
  expect(element().currentTime).toBe(42);
  expect(button("Play Rain")).not.toBeNull();
});

it("pauses a recording left playing in another chat when the next one starts", async () => {
  const [rain, wind] = ["https://example.com/rain.mp3", "https://example.com/wind.mp3"];
  await act(async () => root.render([audio("Rain", rain), audio("Wind", wind)]));
  await act(async () => button("Play Rain")!.click());
  await act(async () => root.render([audio("Rain", rain, false), audio("Wind", wind)]));
  expect(element(0).paused).toBe(false);
  await act(async () => root.render([audio("Rain", rain), audio("Wind", wind)]));
  expect(button("Pause Rain")).not.toBeNull();
  await act(async () => root.render([audio("Rain", rain, false), audio("Wind", wind)]));
  await act(async () => button("Play Wind")!.click());
  expect([element(0).paused, element(1).paused]).toEqual([true, false]);
});

it("goes on where a video was when its link is renewed, but not in another version", async () => {
  const show = (src: string, revision: string | null) =>
    act(async () => root.render(<MediaVideoPlayer src={src} label="Walk" revision={revision} />));
  await show("https://example.com/1.mp4", null);
  await load();
  await goTo(42);
  await show("https://example.com/2.mp4", null);
  await load();
  expect(element().currentTime).toBe(42);
  await show("https://example.com/3.mp4", "changed");
  await load();
  expect(element().currentTime).toBeLessThan(1);
});

it.each(["audio", "video"])(
  "starts replacement %s at the beginning after the old one pauses",
  async (kind) => {
    const show = (src: string, revision: string) =>
      act(async () =>
        root.render(
          kind === "video" ? (
            <MediaVideoPlayer src={src} label="Walk" revision={revision} />
          ) : (
            <MediaAudioPlayer
              src={src}
              label="Walk"
              revision={revision}
              actionsSource={{ kind: "audio", name: "Walk", src }}
            />
          ),
        ),
      );
    await show("/first", "one");
    await load();
    await act(async () => element().play());
    await goTo(32);
    await show("/replacement", "two");
    expect(element().getAttribute("src")).toBe("/first");
    await goTo(42);
    await act(async () => element().pause());
    expect(element().getAttribute("src")).toBe("/replacement");
    await load();
    expect(element().currentTime).toBeLessThan(1);
    if (kind === "audio") expect(container.textContent).toContain("0:00 / 1:40");
  },
);

function failFirstDownload() {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recording");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  download
    .mockReset()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(async () => new Response("clip"));
}

async function tryAgain() {
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  const retry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  );
  await act(async () => retry!.click());
}

it.each(["audio", "video"])(
  "downloads %s again after a network failure with the same link",
  async (kind) => {
    const src = "https://encrypted/recording";
    failFirstDownload();
    await act(async () =>
      root.render(
        kind === "audio" ? audio("Rain", src) : <MediaVideoPlayer src={src} label="Rain" />,
      ),
    );
    await tryAgain();
    expect(download).toHaveBeenCalledTimes(2);
    expect(element().getAttribute("src")).toBe("blob:recording");
  },
);

it("keeps a replacement recording downloaded while the original link was being refreshed", async () => {
  let finish!: () => void;
  const refreshed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const show = (src: string) =>
    act(async () =>
      root.render(
        <MediaAudioPlayer
          src={src}
          label="Rain"
          actionsSource={{ kind: "audio", name: "Rain", src }}
          onRetry={() => refreshed}
        />,
      ),
    );
  failFirstDownload();
  await show("https://encrypted/old");
  await tryAgain();
  await show("https://encrypted/new");
  expect(element().getAttribute("src")).toBe("blob:recording");
  await act(async () => finish());
  expect(download.mock.calls.map(([src]) => src)).toEqual([
    "https://encrypted/old",
    "https://encrypted/new",
  ]);
});

it("offers Play after the source fails mid-playback and returns with a new player", async () => {
  const show = (src: string | null) =>
    act(async () =>
      root.render(
        <MediaAudioPlayer
          src={src}
          sourceFailed={src === null}
          label="Rain"
          actionsSource={{ kind: "audio", name: "Rain", src }}
        />,
      ),
    );
  await show("/rain.wav");
  await load();
  await act(async () => button("Play Rain")!.click());
  await goTo(42);
  await show(null);
  expect(element()).toBeNull();
  await show("/renewed.wav");
  expect(element().paused).toBe(true);
  expect(button("Play Rain")).not.toBeNull();
  await load();
  expect(element().currentTime).toBe(42);
  await act(async () => button("Play Rain")!.click());
  expect(element().paused).toBe(false);
});

it("offers Play after retrying a clip that failed mid-playback", async () => {
  await act(async () => root.render(audio("Rain", "/rain.wav")));
  await load();
  await act(async () => button("Play Rain")!.click());
  expect(button("Pause Rain")).not.toBeNull();
  await act(async () => void element().dispatchEvent(new Event("error")));
  await tryAgain();
  expect(element().paused).toBe(true);
  expect(button("Play Rain")).not.toBeNull();
  await act(async () => button("Play Rain")!.click());
  expect(element().paused).toBe(false);
});

it("keeps Pause when an earlier play request is interrupted and a new one starts", async () => {
  await act(async () => root.render(audio("Rain", "/rain.wav")));
  await load();
  const player = element();
  let interrupt!: () => void;
  const start = player.play.bind(player);
  player.play = () => {
    player.play = start;
    void start();
    return new Promise((_, reject) => {
      interrupt = () => reject(new DOMException("paused", "AbortError"));
    });
  };
  await act(async () => button("Play Rain")!.click());
  await act(async () => button("Pause Rain")!.click());
  await act(async () => button("Play Rain")!.click());
  await act(async () => interrupt());
  expect(player.paused).toBe(false);
  expect(button("Pause Rain")).not.toBeNull();
});
