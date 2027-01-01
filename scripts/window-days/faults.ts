/// <reference lib="dom" />
// @effect-diagnostics preferSchemaOverJson:off globalTimers:off - Inject faults on the renderer side of a real test connection.
type Reply = "normal" | "slow" | "lost";
declare global {
  interface Window {
    day: {
      reply: Reply;
      delayDispatch: boolean;
      holdNext?: "answer" | "draft" | "undo-time";
      oldReceipt?: boolean;
      releaseWrite?: () => void;
      dropDispatch: boolean;
      full: boolean;
      refused: boolean;
      dropped: boolean;
      legacy: boolean;
      legacyHit: boolean;
      pending: () => boolean;
      holdPicture: boolean;
      pictureWaiting: boolean;
      releasePicture: () => void;
      disconnect: () => void;
      focus: (front: boolean) => void;
    };
  }
}

export function installFaults(secondHost?: string) {
  if (location.protocol !== "http:") return;
  const sockets = new Set<WebSocket>();
  const pictures: (() => void)[] = [];
  const writes = new Set<Set<string>>();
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
    dropDispatch: false,
    full: false,
    refused: false,
    dropped: false,
    legacy: sessionStorage.getItem("window-day:legacy") === "1",
    legacyHit: false,
    pending: () => [...writes].some((requests) => requests.size > 0),
    holdPicture: false,
    pictureWaiting: false,
    releasePicture() {
      window.day.holdPicture = false;
      window.day.pictureWaiting = false;
      for (const release of pictures.splice(0)) release();
    },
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
    oldEdits = sessionStorage.getItem("window-day:old-edits") === "1";
    editRequests = new Set<string>();
    requests = new Set<string>();
    pending = new Map<string, Reply>();
    constructor(url: string | URL, protocols?: string | string[]) {
      // A build containing a dev origin must never reach an unrelated running server.
      const target = new URL(url, location.href);
      if (target.host !== location.host && target.host !== secondHost)
        throw new Error("Expected the window sandbox WebSocket");
      super(url, protocols);
      sockets.add(this);
      writes.add(this.requests);
      this.addEventListener("close", () => {
        sockets.delete(this);
        writes.delete(this.requests);
      });
      this.addEventListener(
        "message",
        (event) => {
          if (typeof event.data !== "string") return;
          // The slot gets its final height from the URL reply, before Chrome asks for bytes.
          if (window.day.holdPicture && event.data.includes('"imageDimensions"')) {
            window.day.pictureWaiting = true;
            event.stopImmediatePropagation();
            pictures.push(() =>
              this.dispatchEvent(new MessageEvent("message", { data: event.data })),
            );
            return;
          }
          // Earlier computers advertised no checked edits, and returned just a sequence.
          if (this.oldEdits && event.data.includes('"checked')) {
            const value = event.data
              .replaceAll('"checkedEdits":true', '"checkedEdits":false')
              .replaceAll('"checkedSettleUndo":true', '"checkedSettleUndo":false');
            if (value !== event.data) Object.defineProperty(event, "data", { value });
          }
          if (!this.requests.size) return;
          const message = JSON.parse(event.data);
          if (message._tag !== "Exit") return;
          const key = String(message.requestId);
          if (this.editRequests.delete(key) && message.exit._tag === "Success") {
            window.day.oldReceipt = true;
            delete message.exit.value.archivedAt;
            delete message.exit.value.settledAt;
            Object.defineProperty(event, "data", { value: JSON.stringify(message) });
          }
          const action = this.pending.get(key);
          if (!action) {
            this.requests.delete(key);
            return;
          }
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
        if (this.oldEdits && request.tag === "orchestration.dispatchCommand") {
          const edit = request.payload;
          if (edit.type === "thread.archive" || edit.type === "thread.settle")
            this.editRequests.add(String(request.id));
          if (edit.expectedArchivedAt || edit.expectedSettledAt) {
            delete edit.expectedArchivedAt;
            delete edit.expectedSettledAt;
            data = JSON.stringify(request);
          }
        }
        if (
          request.tag === "orchestration.dispatchCommand" ||
          request.tag === "scheduledTasks.upsert"
        )
          this.requests.add(String(request.id));
        if (
          (request.payload?.type === "runtime-request.respond" &&
            window.day.holdNext === "answer") ||
          (request.tag === "drafts.write" && window.day.holdNext === "draft") ||
          (request.tag === "orchestration.getThreadShell" &&
            window.day.oldReceipt &&
            window.day.holdNext === "undo-time")
        ) {
          delete window.day.holdNext;
          window.day.releaseWrite = () => {
            delete window.day.releaseWrite;
            this.write(data);
          };
          return;
        }
        if (request.payload?.type === "message.dispatch" && window.day.dropDispatch) {
          window.day.dropDispatch = false;
          window.day.dropped = true;
          return;
        }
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
