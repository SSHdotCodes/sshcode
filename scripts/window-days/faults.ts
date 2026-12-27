/// <reference lib="dom" />
// @effect-diagnostics preferSchemaOverJson:off globalTimers:off - Inject faults on the renderer side of a real test connection.
type Reply = "normal" | "slow" | "lost";
declare global {
  interface Window {
    day: {
      reply: Reply;
      delayDispatch: boolean;
      full: boolean;
      refused: boolean;
      dropped: boolean;
      legacy: boolean;
      legacyHit: boolean;
      disconnect: () => void;
      focus: (front: boolean) => void;
    };
  }
}

export function installFaults() {
  if (location.protocol !== "http:") return;
  const sockets = new Set<WebSocket>();
  // Chromium headless reports focus in every visible window. Keep the one behind
  // visible (it still paints), but give only the front window a read receipt.
  const hasFocus = document.hasFocus.bind(document);
  let focused = sessionStorage.getItem("window-day:behind") !== "1";
  document.hasFocus = () => focused && hasFocus();
  window.day = {
    focus(front) {
      if (front === focused) return;
      focused = front;
      sessionStorage.setItem("window-day:behind", front ? "0" : "1");
      window.dispatchEvent(new Event(front ? "focus" : "blur"));
    },
    reply: "normal",
    delayDispatch: false,
    full: false,
    refused: false,
    dropped: false,
    legacy: sessionStorage.getItem("window-day:legacy") === "1",
    legacyHit: false,
    disconnect() {
      for (const socket of sockets) socket.close(4001);
    },
  };
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (window.day.full && this === localStorage) {
      if (key.startsWith("t3code:composer-drafts:")) window.day.refused = true;
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    return set.call(this, key, value);
  };
  window.WebSocket = class extends WebSocket {
    pending = new Map<string, Reply>();
    constructor(url: string | URL, protocols?: string | string[]) {
      // A build containing a dev origin must never reach an unrelated running server.
      const target = new URL(url, location.href);
      if (target.host !== location.host) throw new Error("Expected the window sandbox WebSocket");
      super(url, protocols);
      sockets.add(this);
      this.addEventListener("close", () => sockets.delete(this));
      this.addEventListener(
        "message",
        (event) => {
          if (!this.pending.size || typeof event.data !== "string") return;
          const message = JSON.parse(event.data);
          if (message._tag !== "Exit") return;
          const key = String(message.requestId);
          const action = this.pending.get(key);
          if (!action) return;
          this.pending.delete(key);
          event.stopImmediatePropagation();
          if (action === "lost") {
            window.day.dropped = true;
            this.close(4001);
          } else {
            setTimeout(
              () => this.dispatchEvent(new MessageEvent("message", { data: event.data })),
              800,
            );
          }
        },
        true,
      );
    }
    override send(data: Parameters<WebSocket["send"]>[0]) {
      if (typeof data === "string" && data.includes('"Request"')) {
        const request = JSON.parse(data);
        if (request.payload?.type === "message.dispatch" && window.day.delayDispatch) {
          window.day.delayDispatch = false;
          setTimeout(() => this.write(data), 600);
          return;
        }
        if (
          (request.payload?.type === "message.dispatch" ||
            request.tag === "scheduledTasks.upsert") &&
          window.day.reply !== "normal"
        ) {
          this.pending.set(String(request.id), window.day.reply);
          window.day.reply = "normal";
        }
        // Older servers don't implement this optional subscription. Use the server's
        // own response to an unknown method, with the same request id.
        if (request.tag === "scheduledTasks.subscribe" && window.day.legacy) {
          window.day.legacyHit = true;
          data = JSON.stringify({ ...request, tag: "windowDays.unavailable" });
        }
        // A sandbox may not be able to start a nested browser. Supply a blank tab to
        // the real panel without starting another Chrome or visiting any URL.
        if (request.tag === "preview.open" && !request.payload.url) {
          const value = {
            threadId: request.payload.threadId,
            tabId: "window-day-tab",
            navStatus: { _tag: "Idle" },
            canGoBack: false,
            canGoForward: false,
            runtime: "server",
            updatedAt: "2026-01-01T00:00:00Z",
          };
          const data = JSON.stringify({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success", value },
          });
          queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
          return;
        }
      }
      this.write(data);
    }
    private write(data: Parameters<WebSocket["send"]>[0]) {
      // Routing even one preview frame replaces every socket with Playwright's
      // wrapper. Like Chrome, report a closing write to the console (watched by
      // the player) instead of throwing it into the RPC client.
      try {
        super.send(data);
      } catch (error) {
        if (
          !(error instanceof DOMException) ||
          this.readyState < WebSocket.CLOSING ||
          error.message !== "WebSocket is already in CLOSING or CLOSED state."
        )
          throw error;
        // @effect-diagnostics-next-line globalConsole:off - Report the same browser error as native WebSocket.
        console.error(error.message);
      }
    }
  };
}

// Headless Chrome can keep even a background page visible.
export function setHidden(hidden: boolean) {
  if (hidden) {
    Object.defineProperties(document, {
      hidden: { configurable: true, value: true },
      visibilityState: { configurable: true, value: "hidden" },
    });
  } else {
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(document, "visibilityState");
  }
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event(hidden ? "blur" : "focus"));
}
