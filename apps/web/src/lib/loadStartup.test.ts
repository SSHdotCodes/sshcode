// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { loadStartup } from "./loadStartup";

describe("loading the app module", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  const dropped = new TypeError("Failed to fetch dynamically imported module: main.js");

  it("retries a dropped request, then starts the app once", async () => {
    vi.useFakeTimers();
    const app = { startup: Promise.resolve() };
    const load = vi
      .fn()
      .mockRejectedValueOnce(dropped)
      .mockRejectedValueOnce(dropped)
      .mockResolvedValue(app);
    const result = loadStartup(load);
    await vi.runAllTimersAsync();
    expect(await result).toBe(app);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("waits for each dropped stylesheet, including when one fails twice", async () => {
    vi.useFakeTimers();
    document.body.innerHTML =
      '<link rel="stylesheet" href="one.css"><link rel="stylesheet" href="two.css">';
    const load = vi
      .fn()
      .mockImplementationOnce(async () => {
        for (const link of document.querySelectorAll("link"))
          link.dispatchEvent(new Event("error"));
        throw new Error("Unable to preload CSS for one.css");
      })
      .mockResolvedValue("app");
    const result = loadStartup(load);
    await vi.advanceTimersToNextTimerAsync();
    const [one, two] = document.querySelectorAll("link");
    one!.dispatchEvent(new Event("error"));
    two!.dispatchEvent(new Event("load"));
    await vi.advanceTimersToNextTimerAsync();
    expect(load).toHaveBeenCalledOnce();
    document.querySelector("link")!.dispatchEvent(new Event("load"));
    expect(await result).toBe("app");
    expect(document.querySelectorAll("link")[1]).toBe(two);
  });

  it("stops on a persistent outage", async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockRejectedValue(dropped);
    const result = expect(loadStartup(load)).rejects.toBe(dropped);
    await vi.runAllTimersAsync();
    await result;
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("does not retry a module that threw while running", async () => {
    const error = new TypeError("Bad argument");
    const load = vi.fn().mockRejectedValue(error);
    await expect(loadStartup(load)).rejects.toBe(error);
    expect(load).toHaveBeenCalledOnce();
  });
});
