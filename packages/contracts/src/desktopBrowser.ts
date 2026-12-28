import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * The desktop app renders browser tabs for the server it launched, and the
 * server drives them with the same engine as its headless tabs. Messages
 * travel as newline-delimited JSON over two bootstrap file descriptors, so
 * only that one server can reach the desktop's pages; nothing listens on a port.
 *
 * Each tab carries one CDP connection, multiplexed by `tabId`. CDP frames pass
 * through untouched; the desktop answers them with `CdpRelay`.
 */

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};

/** Desktop -> server. */
export const DesktopBrowserEvent = Schema.Union([
  /**
   * The desktop is creating a `<webview>` for this server tab, so `attached` follows. It only
   * mounts tabs of chats someone opened there; for any other tab the server hears nothing.
   */
  Schema.Struct({ type: Schema.Literal("mounting"), ...TabKey }),
  /** A desktop `<webview>` for this server tab is attached and can be driven. */
  Schema.Struct({
    type: Schema.Literal("attached"),
    ...TabKey,
    /** The guest left the first address to the server so it can collect immediate downloads. */
    awaitingNavigation: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  /** One CDP message from the tab's relay. */
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

/** Server -> desktop. */
export const DesktopBrowserCommand = Schema.Union([
  /** One CDP message for the tab's relay. */
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /** The server runs this tab itself, so a fresh page loads its first address undriven. */
  Schema.Struct({ type: Schema.Literal("load"), ...TabKey, url: Schema.String }),
  /** The server stopped driving this tab, so the relay can drop its sessions. */
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  /** Where an agent action is about to land, so the desktop draws its cursor there. */
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /**
   * An agent's work on the page starts or ends. The server reads the page as well while a
   * person uses it, so its commands alone do not say who a download or file picker is for.
   */
  Schema.Struct({
    type: Schema.Literal("acting"),
    ...TabKey,
    phase: Schema.Literals(["start", "end"]),
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;
