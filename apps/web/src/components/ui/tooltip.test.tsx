// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./menu";
import {
  dismissActiveTooltip,
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "./tooltip";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Tooltip lazy mounting", () => {
  it("defers popup children until hovered and preserves trigger DOM identity and refs", async () => {
    const popupContentRender = vi.fn();
    function PopupBody() {
      popupContentRender();
      return <span>Lazy tooltip content</span>;
    }

    let capturedNode: HTMLButtonElement | null = null;
    function Harness() {
      const ref = useRef<HTMLButtonElement | null>(null);
      return (
        <TooltipProvider delay={100} closeDelay={0}>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  ref={(node) => {
                    ref.current = node;
                    capturedNode = node;
                  }}
                  type="button"
                >
                  Hover me
                </button>
              }
            />
            <TooltipPopup>
              <PopupBody />
            </TooltipPopup>
          </Tooltip>
        </TooltipProvider>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    expect(trigger).toBeTruthy();
    expect(capturedNode).toBe(trigger);
    expect(popupContentRender).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();

    // Hover opens after delay without remounting the trigger element.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(110);
    });

    expect(container.querySelector("button")).toBe(trigger);
    expect(popupContentRender).toHaveBeenCalled();
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Lazy tooltip content",
    );

    // Leaving closes and unmounts the popup.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseleave"));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("opens on keyboard focus without losing focus, dismisses on Escape and blur, and respects disabled", async () => {
    function Harness() {
      const [disabled, setDisabled] = useState(false);
      return (
        <>
          <button type="button" data-testid="toggle" onClick={() => setDisabled((v) => !v)}>
            toggle
          </button>
          <Tooltip disabled={disabled}>
            <TooltipTrigger>Focusable</TooltipTrigger>
            <TooltipPopup>Focus help</TooltipPopup>
          </Tooltip>
        </>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="tooltip-trigger"]')!;
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="toggle"]')!;

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      trigger.focus();
    });
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Focus help",
    );

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-focus while disabled does not open.
    await act(async () => {
      trigger.blur();
      toggle.click();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      trigger.focus();
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("cancels delayed hover on scroll and suppresses outer tooltip when hovering a nested trigger", async () => {
    await act(async () => {
      root.render(
        <TooltipProvider delay={150} closeDelay={0}>
          <TooltipScrollDismissArea>
            <div data-testid="scroll-host">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <div role="button" tabIndex={0} data-testid="outer">
                      Outer
                      <Tooltip>
                        <TooltipTrigger
                          delay={50}
                          render={
                            <button type="button" data-testid="inner">
                              Inner
                            </button>
                          }
                        />
                        <TooltipPopup>Inner tip</TooltipPopup>
                      </Tooltip>
                    </div>
                  }
                />
                <TooltipPopup>Outer tip</TooltipPopup>
              </Tooltip>
            </div>
          </TooltipScrollDismissArea>
        </TooltipProvider>,
      );
    });

    const outer = container.querySelector<HTMLElement>('[data-testid="outer"]')!;
    const inner = container.querySelector<HTMLElement>('[data-testid="inner"]')!;
    const scrollHost = container.querySelector<HTMLElement>('[data-testid="scroll-host"]')!;

    // Hovering outer then moving onto nested inner cancels outer and shows only inner.
    await act(async () => {
      outer.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      outer.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Outer tip",
    );

    await act(async () => {
      inner.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      inner.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(60);
    });
    const openPopups = [...document.querySelectorAll('[data-slot="tooltip-popup"][data-open]')];
    expect(openPopups.map((el) => el.textContent)).toEqual(["Inner tip"]);

    // Scrolling dismisses the active hover tooltip.
    await act(async () => {
      scrollHost.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("closes at a click on its trigger, unless that trigger only explains itself", async () => {
    for (const closeOnClick of [true, false]) {
      await act(async () =>
        root.render(
          <TooltipProvider key={String(closeOnClick)} delay={0} closeDelay={0}>
            <Tooltip>
              <TooltipTrigger
                closeOnClick={closeOnClick}
                render={
                  <div tabIndex={0} data-testid="row">
                    <span data-testid="label">Context</span>
                  </div>
                }
              />
              <TooltipPopup>How full it is</TooltipPopup>
            </Tooltip>
            <p data-testid="beside">Beside</p>
          </TooltipProvider>,
        ),
      );
      const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
      const press = (target: HTMLElement) =>
        act(async () => {
          for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
            target.dispatchEvent(
              new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, detail: 1 }),
            );
          await vi.advanceTimersByTimeAsync(10);
        });
      const shown = () =>
        document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent ?? null;
      await act(async () => {
        find("row").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        find("row").dispatchEvent(new MouseEvent("mouseenter"));
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(shown()).toBe("How full it is");
      await press(find("label"));
      expect(shown()).toBe(closeOnClick ? null : "How full it is");
      await press(find("beside"));
      expect(shown()).toBeNull();
    }
  });

  it("dismisses a hovered tooltip that reports its open state when the area scrolls", async () => {
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(
        <TooltipProvider delay={0} closeDelay={0}>
          <TooltipScrollDismissArea>
            <div data-testid="scroll-host">
              <Tooltip onOpenChange={onOpenChange}>
                <TooltipTrigger
                  render={
                    <button type="button" data-testid="reported">
                      Reported
                    </button>
                  }
                />
                <TooltipPopup>Reported tip</TooltipPopup>
              </Tooltip>
            </div>
          </TooltipScrollDismissArea>
        </TooltipProvider>,
      );
    });
    const trigger = container.querySelector<HTMLElement>('[data-testid="reported"]')!;
    const scrollHost = container.querySelector<HTMLElement>('[data-testid="scroll-host"]')!;

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Reported tip",
    );

    await act(async () => {
      scrollHost.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false, expect.anything());
  });

  it("closes an open tooltip cleanly when its subtree is hidden via Activity", async () => {
    const { Activity } = await import("react");
    function Harness({ hidden }: { readonly hidden: boolean }) {
      return (
        <Activity mode={hidden ? "hidden" : "visible"}>
          <Tooltip>
            <TooltipTrigger delay={0}>Action</TooltipTrigger>
            <TooltipPopup>Hidden pane tip</TooltipPopup>
          </Tooltip>
        </Activity>
      );
    }

    await act(async () => {
      root.render(<Harness hidden={false} />);
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="tooltip-trigger"]')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Hidden pane tip",
    );

    await act(async () => {
      root.render(<Harness hidden={true} />);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });
  it("treats a trigger's disabled as tooltip-disabled and never disables the element", async () => {
    const onClick = vi.fn();
    function Harness({ disabled }: { readonly disabled: boolean }) {
      return (
        <>
          <Tooltip>
            <TooltipTrigger
              disabled={disabled}
              delay={0}
              render={
                <button type="button" data-testid="rendered" onClick={onClick}>
                  Reset
                </button>
              }
            />
            <TooltipPopup>Reset tip</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger disabled={disabled} data-testid="plain">
              Plain
            </TooltipTrigger>
            <TooltipPopup>Plain tip</TooltipPopup>
          </Tooltip>
        </>
      );
    }
    const hover = async (element: HTMLElement) => {
      await act(async () => {
        element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        element.dispatchEvent(new MouseEvent("mouseenter"));
        await vi.advanceTimersByTimeAsync(700);
      });
    };
    const openPopups = () =>
      [...document.querySelectorAll('[data-slot="tooltip-popup"][data-open]')].map(
        (element) => element.textContent,
      );

    await act(async () => {
      root.render(<Harness disabled />);
    });
    const rendered = container.querySelector<HTMLButtonElement>('[data-testid="rendered"]')!;
    const plain = container.querySelector<HTMLButtonElement>('[data-testid="plain"]')!;
    expect(rendered.disabled).toBe(false);
    expect(plain.disabled).toBe(false);
    // A disabled trigger is not one a parent tooltip yields to, as in Base UI.
    expect(rendered.hasAttribute("data-base-ui-tooltip-trigger")).toBe(false);
    expect(rendered.hasAttribute("data-trigger-disabled")).toBe(true);
    await hover(rendered);
    await hover(plain);
    expect(openPopups()).toEqual([]);
    await act(async () => {
      rendered.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<Harness disabled={false} />);
    });
    expect(rendered.hasAttribute("data-base-ui-tooltip-trigger")).toBe(true);
    expect(rendered.hasAttribute("data-popup-open")).toBe(false);
    await hover(rendered);
    expect(openPopups()).toEqual(["Reset tip"]);
    // Like a Base UI trigger, it marks itself while its tooltip is open.
    expect(rendered.hasAttribute("data-popup-open")).toBe(true);

    // Disabling the trigger while its tooltip is open closes it.
    await act(async () => {
      root.render(<Harness disabled />);
    });
    expect(openPopups()).toEqual([]);
    expect(rendered.hasAttribute("data-popup-open")).toBe(false);
  });

  it("keeps a controlled tooltip nested in a lazy one on its own state", async () => {
    function Harness({ innerOpen }: { readonly innerOpen: boolean }) {
      return (
        <Tooltip>
          <TooltipTrigger
            render={
              <div role="button" tabIndex={0} data-testid="outer">
                Outer
                <Tooltip open={innerOpen} onOpenChange={() => {}}>
                  <TooltipTrigger render={<button type="button">Inner</button>} />
                  <TooltipPopup>Inner tip</TooltipPopup>
                </Tooltip>
              </div>
            }
          />
          <TooltipPopup>Outer tip</TooltipPopup>
        </Tooltip>
      );
    }
    const openPopups = () =>
      [...document.querySelectorAll('[data-slot="tooltip-popup"][data-open]')].map(
        (element) => element.textContent,
      );

    await act(async () => {
      root.render(<Harness innerOpen />);
    });
    expect(openPopups()).toEqual(["Inner tip"]);

    await act(async () => {
      root.render(<Harness innerOpen={false} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const outer = container.querySelector<HTMLElement>('[data-testid="outer"]')!;
    await act(async () => {
      outer.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      outer.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(openPopups()).toEqual(["Outer tip"]);
  });

  it("opens on focus only when the browser calls it focus-visible, if it can tell", async () => {
    await act(async () => {
      root.render(
        <Tooltip>
          <TooltipTrigger>Focusable</TooltipTrigger>
          <TooltipPopup>Focus help</TooltipPopup>
        </Tooltip>,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="tooltip-trigger"]')!;
    const matches = Element.prototype.matches;
    const focusWith = async (focusVisible: (element: Element) => boolean) => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
        const spy = vi.spyOn(Element.prototype, "matches").mockImplementation(function (
          this: Element,
          selector: string,
        ) {
          return selector === ":focus-visible" ? focusVisible(this) : matches.call(this, selector);
        });
        try {
          trigger.focus();
        } finally {
          spy.mockRestore();
        }
      });
    };
    // Registers keyboard modality tracking for this document.
    await focusWith(() => false);
    await act(async () => {
      trigger.blur();
    });

    // A keystroke happened, but the browser says this focus is not focus-visible.
    await focusWith(() => false);
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    await act(async () => {
      trigger.blur();
    });

    // Without :focus-visible support, the last keystroke decides.
    await focusWith(() => {
      throw new SyntaxError("unsupported selector");
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Focus help",
    );
  });

  it("closes an open tooltip and cancels pending hover when its trigger unmounts", async () => {
    function Harness({ showTrigger }: { readonly showTrigger: boolean }) {
      return (
        <Tooltip>
          {showTrigger ? (
            <TooltipTrigger delay={100} data-testid="trigger">
              Action
            </TooltipTrigger>
          ) : null}
          <TooltipPopup>Trigger tip</TooltipPopup>
        </Tooltip>
      );
    }

    await act(async () => {
      root.render(<Harness showTrigger />);
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;

    // Open tooltip, then unmount only the trigger while Tooltip stays mounted.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(110);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Trigger tip",
    );

    await act(async () => {
      root.render(<Harness showTrigger={false} />);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();

    // Remount, start a delayed hover, then unmount trigger before the delay elapses.
    await act(async () => {
      root.render(<Harness showTrigger />);
    });
    const remounted = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    await act(async () => {
      remounted.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      remounted.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(40);
    });
    await act(async () => {
      root.render(<Harness showTrigger={false} />);
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("never leaves two tooltips open at once across separate providers or ungrouped tooltips", async () => {
    await act(async () => {
      root.render(
        <>
          <Tooltip>
            <TooltipTrigger delay={0} data-testid="first">
              First
            </TooltipTrigger>
            <TooltipPopup>First tip</TooltipPopup>
          </Tooltip>
          <TooltipProvider delay={0}>
            <Tooltip>
              <TooltipTrigger delay={0} data-testid="second">
                Second
              </TooltipTrigger>
              <TooltipPopup>Second tip</TooltipPopup>
            </Tooltip>
          </TooltipProvider>
        </>,
      );
    });
    const first = container.querySelector<HTMLButtonElement>('[data-testid="first"]')!;
    const second = container.querySelector<HTMLButtonElement>('[data-testid="second"]')!;
    const openPopups = () =>
      [...document.querySelectorAll('[data-slot="tooltip-popup"][data-open]')].map(
        (element) => element.textContent,
      );

    await act(async () => {
      first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      first.dispatchEvent(new MouseEvent("mouseenter"));
    });
    expect(openPopups()).toEqual(["First tip"]);

    // Hover the second tooltip without sending mouseleave on the first.
    await act(async () => {
      second.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      second.dispatchEvent(new MouseEvent("mouseenter"));
    });
    expect(openPopups()).toEqual(["Second tip"]);
  });

  it("opens on focus-visible when a focusable button sits inside a wrapper trigger", async () => {
    await act(async () => {
      root.render(
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex" />}>
            <button type="button" data-testid="wrapped-send">
              Send
            </button>
          </TooltipTrigger>
          <TooltipPopup>Submit message</TooltipPopup>
        </Tooltip>,
      );
    });
    const button = container.querySelector<HTMLButtonElement>('[data-testid="wrapped-send"]')!;
    const matches = Element.prototype.matches;
    const spy = vi.spyOn(Element.prototype, "matches").mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      return selector === ":focus-visible" ? this === button : matches.call(this, selector);
    });
    try {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
        button.focus();
      });
    } finally {
      spy.mockRestore();
    }
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Submit message",
    );
  });

  it("dismisses open and pending tooltips on route change and Escape", async () => {
    await act(async () => {
      root.render(
        <Tooltip>
          <TooltipTrigger delay={150} data-testid="trigger">
            Nav item
          </TooltipTrigger>
          <TooltipPopup>Nav tip</TooltipPopup>
        </Tooltip>,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;

    // Pending hover cancelled by Escape.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(50);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();

    // Open tooltip dismissed by route navigation callback.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Nav tip",
    );

    await act(async () => {
      dismissActiveTooltip();
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();

    // Open tooltip also dismissed by popstate.
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent("mouseenter"));
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
      "Nav tip",
    );

    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  });

  it("leaves a menu's button marked as open while the menu is, whichever wraps the other", async () => {
    function Harness({ open }: { readonly open: boolean }) {
      return (
        <>
          <Menu open={open}>
            <Tooltip>
              <TooltipTrigger
                render={<MenuTrigger render={<button type="button" data-testid="inside" />} />}
              >
                More
              </TooltipTrigger>
              <TooltipPopup>More</TooltipPopup>
            </Tooltip>
            <MenuPopup>
              <MenuItem>One</MenuItem>
            </MenuPopup>
          </Menu>
          <Menu open={open}>
            <Tooltip>
              <MenuTrigger
                render={<TooltipTrigger render={<button type="button" data-testid="outside" />} />}
              >
                More
              </MenuTrigger>
              <TooltipPopup>More</TooltipPopup>
            </Tooltip>
            <MenuPopup>
              <MenuItem>Two</MenuItem>
            </MenuPopup>
          </Menu>
        </>
      );
    }
    const marked = () =>
      ["inside", "outside"].map((id) =>
        document.querySelector(`[data-testid="${id}"]`)!.hasAttribute("data-popup-open"),
      );

    await act(async () => root.render(<Harness open={false} />));
    expect(marked()).toEqual([false, false]);
    await act(async () => {
      root.render(<Harness open />);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(marked()).toEqual([true, true]);
  });
});
