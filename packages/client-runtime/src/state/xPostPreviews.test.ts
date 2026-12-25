import type { XPostPreview } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { loadXPostPreview, rememberedXPostPreview, watchXPostPreview } from "./xPostPreviews.ts";

const card = (id: string): XPostPreview => ({
  url: `https://x.com/a/status/${id}`,
  authorName: "A",
  authorHandle: "a",
  text: id,
  createdAt: null,
  image: null,
});

it("looks a post up once and remembers found and missing posts", async () => {
  const read = vi.fn(async () => card("1"));
  const [first, second] = await Promise.all([
    loadXPostPreview("env:1", read),
    loadXPostPreview("env:1", read),
  ]);
  expect(first).toEqual(card("1"));
  expect(second).toEqual(card("1"));
  expect(read).toHaveBeenCalledTimes(1);
  expect(rememberedXPostPreview("env:1")).toEqual(card("1"));

  expect(rememberedXPostPreview("env:2")).toBeUndefined();
  await loadXPostPreview("env:2", async () => null);
  expect(rememberedXPostPreview("env:2")).toBeNull();
});

it("does not remember a failed call", async () => {
  expect(await loadXPostPreview("env:3", async () => undefined)).toBeUndefined();
  expect(
    await loadXPostPreview("env:3", () => Promise.reject(new Error("offline"))),
  ).toBeUndefined();
  expect(rememberedXPostPreview("env:3")).toBeUndefined();
  expect(await loadXPostPreview("env:3", async () => card("3"))).toEqual(card("3"));
});

it("stays small", async () => {
  for (let index = 0; index < 205; index += 1)
    await loadXPostPreview(`cap:${index}`, async () => card(String(index)));
  expect(rememberedXPostPreview("cap:0")).toBeUndefined();
  expect(rememberedXPostPreview("cap:204")).toEqual(card("204"));
});

it("asks a few more times for a card whose lookup failed, until it is gone from the screen", async () => {
  vi.useFakeTimers();
  try {
    const found = vi.fn();
    const read = vi.fn(async (): Promise<XPostPreview | undefined> => undefined);
    const watch = watchXPostPreview("watch:1", read, found);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValue(card("9"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(found).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(read).toHaveBeenCalledTimes(3);
    watch.stop();

    const never = vi.fn(async (): Promise<XPostPreview | undefined> => undefined);
    const other = watchXPostPreview("watch:2", never, found);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(never).toHaveBeenCalledTimes(4);
    other.again();
    await vi.advanceTimersByTimeAsync(0);
    expect(never).toHaveBeenCalledTimes(5);
    other.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(never).toHaveBeenCalledTimes(5);
    expect(found).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
