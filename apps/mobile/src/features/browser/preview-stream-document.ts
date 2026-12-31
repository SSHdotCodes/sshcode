import type { PreviewStreamAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { PreviewStreamHostSetup } from "@t3tools/contracts";
import type {
  PreviewStreamControl,
  PreviewStreamDownload,
  PreviewStreamFileChooser,
} from "@t3tools/client-runtime/preview/server-browser-stream";

import {
  buildStreamDocumentCsp,
  escapeInlineJsonForScript,
  parseStreamConfigurationOrigins,
} from "../../lib/streamWebViewSecurity";

export interface PreviewStreamConfiguration {
  readonly access: PreviewStreamAccess;
  readonly threadId: string;
  readonly tabId: string;
  /** Taps, scrolls, keys, and `resize` to the view size. The floating player only watches. */
  readonly interactive: boolean;
  readonly background: string;
}

/** Messages the WebView document posts to the native view. */
export type PreviewStreamMessage =
  | ({ readonly type: "control" } & PreviewStreamControl)
  | {
      readonly type: "status";
      readonly status: "connecting" | "streaming" | "error";
      readonly detail?: string;
    }
  | { readonly type: "unauthorized" }
  | { readonly type: "gone" }
  /** The page this viewer controls opened a new tab. */
  | { readonly type: "popup"; readonly tabId: string }
  | ({ readonly type: "hostSetup" } & PreviewStreamHostSetup)
  | { readonly type: "viewport"; readonly width: number; readonly height: number }
  | { readonly type: "clipboard"; readonly text: string }
  | ({ readonly type: "download" } & PreviewStreamDownload)
  | { readonly type: "fileChooser"; readonly chooser: PreviewStreamFileChooser | null }
  | {
      readonly type: "pictureInPicture";
      readonly supported: boolean;
      readonly active: boolean;
      readonly detail?: string;
    };

export function previewStreamDocument(configuration: string, script: string) {
  // Tickets and URLs are data, including any HTML delimiter characters.
  const safeConfiguration = escapeInlineJsonForScript(configuration);
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const csp = buildStreamDocumentCsp(parseStreamConfigurationOrigins(configuration), {
    allowMediaStream: true,
  });
  const failure = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"status",status:"error",detail:"Browser viewer stopped unexpectedly."}));`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  html, body { height: 100%; overflow: hidden; }
  body { margin: 0; }
  body > div { position: fixed; left: 0; top: 0; width: 100%; height: 100%; overflow: hidden; }
  canvas, video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  canvas { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  video { pointer-events: none; }
  /* The agent's pointer, positioned over the letterboxed frame by the viewer script. */
  .agent-cursor {
    position: absolute; left: 0; top: 0; width: 20px; height: 20px; pointer-events: none;
    opacity: 0; transition: opacity 150ms ease-out, transform 150ms ease-out;
  }
  .agent-cursor svg { position: relative; display: block; filter: drop-shadow(0 1px 1px rgba(0,0,0,.35)); }
  .agent-cursor .ping {
    position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%;
    background: rgba(59,130,246,.3); animation: agent-cursor-ping 600ms ease-out forwards;
  }
  @keyframes agent-cursor-ping { from { transform: scale(.6); opacity: 1; } to { transform: scale(2.2); opacity: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .agent-cursor { transition: none; }
    .agent-cursor .ping { animation: none; opacity: 0; }
  }
  /* Pinned so focus never scrolls; 16px keeps iOS from zooming on focus. */
  textarea {
    position: fixed; left: 0; top: 0; width: 1px; height: 1px;
    padding: 0; margin: -1px; border: 0; overflow: hidden;
    clip: rect(0, 0, 0, 0); white-space: nowrap; font-size: 16px;
  }
</style></head><body><script>window.addEventListener("error",function(){${failure}});window.addEventListener("unhandledrejection",function(){${failure}});\n${safeScript}\ntry{T3PreviewStream.start(${safeConfiguration});}catch{${failure}}</script></body></html>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPreviewDialog(value: unknown): value is PreviewStreamControl["dialog"] {
  if (value === null) return true;
  return (
    isRecord(value) &&
    (value.dialogId === undefined || typeof value.dialogId === "string") &&
    typeof value.type === "string" &&
    typeof value.message === "string" &&
    typeof value.defaultValue === "string"
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function previewStreamMessage(data: string): PreviewStreamMessage | null {
  try {
    const message: unknown = JSON.parse(data);
    if (!isRecord(message) || typeof message.type !== "string") return null;
    switch (message.type) {
      case "unauthorized":
        return { type: "unauthorized" };
      case "gone":
        return { type: "gone" };
      case "popup":
        return typeof message.tabId === "string" && message.tabId
          ? { type: "popup", tabId: message.tabId }
          : null;
      case "control": {
        if (
          typeof message.canOperate !== "boolean" ||
          (message.controller !== "agent" &&
            message.controller !== "you" &&
            message.controller !== "another-viewer" &&
            message.controller !== "unclaimed") ||
          !isFiniteNumber(message.generation) ||
          !isPreviewDialog(message.dialog)
        ) {
          return null;
        }
        return {
          type: "control",
          canOperate: message.canOperate,
          controller: message.controller,
          generation: message.generation,
          dialog: message.dialog,
        };
      }
      case "status": {
        if (
          (message.status !== "connecting" &&
            message.status !== "streaming" &&
            message.status !== "error") ||
          (message.detail !== undefined && typeof message.detail !== "string")
        ) {
          return null;
        }
        return {
          type: "status",
          status: message.status,
          ...(message.detail !== undefined ? { detail: message.detail } : {}),
        };
      }
      case "hostSetup": {
        if (
          (message.need !== "sandbox" && message.need !== "libraries") ||
          typeof message.command !== "string"
        ) {
          return null;
        }
        return { type: "hostSetup", need: message.need, command: message.command };
      }
      case "viewport": {
        if (
          !isFiniteNumber(message.width) ||
          !isFiniteNumber(message.height) ||
          message.width <= 0 ||
          message.height <= 0
        ) {
          return null;
        }
        return { type: "viewport", width: message.width, height: message.height };
      }
      case "clipboard": {
        if (typeof message.text !== "string") return null;
        return { type: "clipboard", text: message.text };
      }
      case "download": {
        if (
          typeof message.fileName !== "string" ||
          message.fileName.trim().length === 0 ||
          !isFiniteNumber(message.sizeBytes) ||
          message.sizeBytes < 0 ||
          typeof message.url !== "string"
        ) {
          return null;
        }
        return {
          type: "download",
          fileName: message.fileName,
          sizeBytes: message.sizeBytes,
          url: message.url,
        };
      }
      case "fileChooser": {
        if (message.chooser === null) {
          return { type: "fileChooser", chooser: null };
        }
        if (
          !isRecord(message.chooser) ||
          typeof message.chooser.multiple !== "boolean" ||
          typeof message.chooser.accept !== "string" ||
          typeof message.chooser.uploadUrl !== "string" ||
          typeof message.chooser.credentials !== "boolean"
        ) {
          return null;
        }
        return {
          type: "fileChooser",
          chooser: {
            multiple: message.chooser.multiple,
            accept: message.chooser.accept,
            uploadUrl: message.chooser.uploadUrl,
            credentials: message.chooser.credentials,
          },
        };
      }
      case "pictureInPicture": {
        if (
          typeof message.supported !== "boolean" ||
          typeof message.active !== "boolean" ||
          (message.detail !== undefined && typeof message.detail !== "string")
        ) {
          return null;
        }
        return {
          type: "pictureInPicture",
          supported: message.supported,
          active: message.active,
          ...(message.detail !== undefined ? { detail: message.detail } : {}),
        };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}
