import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DesktopServerTrouble } from "@t3tools/contracts";

import { showBootError } from "./lib/bootError";
import { showServerTroubleOnSplash } from "./lib/serverTrouble";

class BootElement extends EventTarget {
  children: BootElement[] = [];
  parentElement: BootElement | null = null;
  textContent = "";

  constructor(readonly tagName: string) {
    super();
  }

  setAttribute() {}

  append(child: BootElement) {
    child.parentElement = this;
    this.children.push(child);
  }

  replaceChildren(...children: BootElement[]) {
    for (const child of this.children) child.parentElement = null;
    for (const child of children) child.parentElement = this;
    this.children = children;
  }

  get text(): string {
    return this.textContent + this.children.map((child) => child.text).join(" ");
  }
}

describe("app startup failures", () => {
  let bootShell: BootElement | null;

  beforeEach(() => {
    vi.resetModules();
    bootShell = new BootElement("div");
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), {
        getElementById: () => bootShell,
        createElement: (tagName: string) => new BootElement(tagName),
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("shows failures from asynchronous app startup", async () => {
    vi.doMock("./main", () => ({ startup: Promise.reject(new Error("Startup chunks failed")) }));

    await import("./bootstrap");
    await vi.dynamicImportSettled();

    expect(bootShell?.text).toContain("Startup chunks failed");
  });

  afterEach(() => {
    vi.doUnmock("./main");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("replaces the splash when an app import throws before main can run", async () => {
    vi.doMock("./main", () => {
      throw new Error("@vitejs/plugin-react can't detect preamble. Something is wrong.");
    });
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });

    await import("./bootstrap");
    await vi.dynamicImportSettled();

    expect(bootShell?.text).toContain("SSHCode could not load.");
    const reloadButton = bootShell?.children[0]?.children.find(
      (element) => element.tagName === "button",
    );
    expect(reloadButton?.text).toBe("Reload");
    reloadButton?.dispatchEvent(new Event("click"));
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([true, false])("shows startup error details only in dev mode, DEV=%s", (dev) => {
    vi.stubEnv("DEV", dev);

    showBootError(new Error("internal module path"));

    expect(bootShell?.text).toContain("SSHCode could not load.");
    expect(bootShell?.text.includes("internal module path")).toBe(dev);
  });

  it("does not replace the app after React removes the splash", () => {
    bootShell = null;
    const createElement = vi.spyOn(document, "createElement");

    showBootError(new Error("late failure"));

    expect(createElement).not.toHaveBeenCalled();
  });

  describe("while the app's own server can't start", () => {
    const trouble: DesktopServerTrouble = {
      kind: "not-starting",
      title: "SSHCode's server can't start because the disk is full",
      detail: "Free up some space.",
    };
    let tell: (trouble: DesktopServerTrouble | null) => void;
    const restartServer = vi.fn(async () => undefined);

    beforeEach(() => {
      bootShell!.append(new BootElement("img"));
      vi.stubGlobal("window", {
        desktopBridge: {
          getServerTrouble: async () => trouble,
          onServerTrouble: (listener: typeof tell) => {
            tell = listener;
            return () => undefined;
          },
          restartServer,
        },
      });
    });

    it("says why on the splash, with one button, until it is over", async () => {
      showServerTroubleOnSplash();
      await vi.waitFor(() => expect(bootShell?.text).toContain(trouble.title));
      expect(bootShell?.text).toContain(trouble.detail);

      const buttons = bootShell!.children[0]!.children.filter(
        (child) => child.tagName === "button",
      );
      expect(buttons.map((button) => button.text)).toEqual(["Try again"]);
      buttons[0]!.dispatchEvent(new Event("click"));
      expect(restartServer).toHaveBeenCalledOnce();

      tell(null);
      expect(bootShell?.children.map((child) => child.tagName)).toEqual(["img"]);
    });

    it("does not hold up a page that loads from a working server on a full disk", async () => {
      showServerTroubleOnSplash();
      await vi.waitFor(() => expect(bootShell?.text).toContain(trouble.title));
      tell({ kind: "disk-full", title: "The disk is full", detail: "Free up some space." });
      expect(bootShell?.children.map((child) => child.tagName)).toEqual(["img"]);
    });

    it("leaves a page that could not load as it is", async () => {
      showServerTroubleOnSplash();
      await vi.waitFor(() => expect(bootShell?.text).toContain(trouble.title));
      showBootError(new Error("chunk"));
      tell(null);
      expect(bootShell?.text).toContain("SSHCode could not load.");
    });
  });
});
