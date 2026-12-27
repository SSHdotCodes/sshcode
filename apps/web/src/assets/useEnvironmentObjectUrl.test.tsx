// @vitest-environment jsdom
import { Activity, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const environmentFetch = vi.hoisted(() => vi.fn());
vi.mock("~/lib/environmentFetch", () => ({
  environmentFetch,
  isEncryptedEnvironmentUrl: (url: string) => url.startsWith("https://encrypted/"),
}));

import { useEnvironmentObjectUrl, useEnvironmentObjectUrls } from "./useEnvironmentObjectUrl";

const live = new Set<string>();
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:${++made}`;
    live.add(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void live.delete(url));
  environmentFetch.mockReset().mockImplementation(async () => new Response("media"));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  live.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Media = (props: { sources: ReadonlyArray<string> }) => React.ReactNode;
const Single: Media = ({ sources }) => <p>{useEnvironmentObjectUrl(sources[0]!).url}</p>;
const Strip: Media = ({ sources }) => <p>{useEnvironmentObjectUrls(sources, true).join(" ")}</p>;
const show = (Media: Media, mode: "visible" | "hidden", sources: ReadonlyArray<string>) =>
  act(async () =>
    root.render(
      <Activity mode={mode}>
        <Media sources={sources} />
      </Activity>,
    ),
  );
const shown = () => document.querySelector("p")!.textContent;

it.each([
  { name: "a recording", Media: Single },
  { name: "a strip of attachments", Media: Strip },
])("keeps $name that was downloaded while its chat is hidden", async ({ Media }) => {
  const sources = ["https://encrypted/a.mp3"];
  await show(Media, "visible", sources);
  expect(shown()).toBe("blob:1");
  await show(Media, "hidden", sources);
  expect(live).toEqual(new Set(["blob:1"]));
  await show(Media, "visible", sources);
  expect(shown()).toBe("blob:1");
  expect(environmentFetch).toHaveBeenCalledTimes(1);

  // Another file, and going away for good, still let go of the old bytes.
  await show(Media, "visible", ["https://encrypted/b.mp3"]);
  expect(live).toEqual(new Set(["blob:2"]));
  await act(async () => root.render(null));
  expect(live.size).toBe(0);
});

it("downloads again on the next return what failed or was cut off", async () => {
  const sources = ["https://encrypted/a.mp3"];
  environmentFetch.mockImplementationOnce(async () => new Response("gone", { status: 503 }));
  await show(Strip, "visible", sources);
  await show(Strip, "hidden", sources);
  environmentFetch.mockImplementationOnce(() => new Promise(() => undefined));
  await show(Strip, "visible", sources);
  await show(Strip, "hidden", sources);
  await show(Strip, "visible", sources);
  expect(environmentFetch).toHaveBeenCalledTimes(3);
  expect(shown()).toBe("blob:1");
});

it("shows each picture as it arrives and keeps the same download as more links arrive", async () => {
  const first = "https://encrypted/a.png";
  const second = "https://encrypted/b.png";
  let sendFirst!: (response: Response) => void;
  environmentFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        sendFirst = resolve;
      }),
  );
  await show(Strip, "visible", [first]);
  await show(Strip, "visible", [first, second, second]);
  expect(shown()).toBe(" blob:1 blob:1");
  expect(environmentFetch).toHaveBeenCalledTimes(2);
  await act(async () => sendFirst(new Response("first")));
  expect(shown()).toBe("blob:2 blob:1 blob:1");
  await show(Strip, "visible", [first]);
  expect(shown()).toBe("blob:2");
  expect(live).toEqual(new Set(["blob:2"]));
});

it("only retries the missing picture on return and keeps one copy of each", async () => {
  const sources = ["https://encrypted/a.png", "https://encrypted/b.png"];
  environmentFetch.mockImplementationOnce(async () => new Response("gone", { status: 503 }));
  await show(Strip, "visible", sources);
  expect(shown()).toBe(" blob:1");
  await show(Strip, "hidden", sources);
  await show(Strip, "visible", sources);
  expect(live.size).toBe(2);
  expect(environmentFetch).toHaveBeenCalledTimes(3);
  expect(shown()).toBe("blob:2 blob:1");
});

it("releases a removed link even when its download finishes after its replacement", async () => {
  let finish!: (response: Response) => void;
  environmentFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await show(Strip, "visible", ["https://encrypted/old.png"]);
  await show(Strip, "visible", ["https://encrypted/new.png"]);
  expect(environmentFetch.mock.calls[0]![1].signal.aborted).toBe(true);
  await act(async () => finish(new Response("old")));
  expect(shown()).toBe("blob:1");
  expect(live).toEqual(new Set(["blob:1"]));
  await act(async () => root.render(null));
  expect(live.size).toBe(0);
});
