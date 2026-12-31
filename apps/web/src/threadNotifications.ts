import type { ClientSettings } from "@t3tools/contracts/settings";
import { MESSAGE_PREVIEW_MAX_CHARS } from "@t3tools/shared/messagePreview";
import { titleFromText } from "@t3tools/shared/secretText";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: "Off",
  notifications: "Notifications only",
  sound: "Sound only",
  "notifications-and-sound": "Notifications with sound",
} satisfies Record<NotificationMode, string>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export const NOTIFICATION_SOUND_EVENT_LABELS = {
  "needs-you": "Only when a chat needs you",
  all: "Also when a chat finishes",
} satisfies Record<ClientSettings["notificationSoundEvents"], string>;

/** Whether this event pings: a finished turn does only when the user asked for those too. */
export function notificationSoundPlays(
  settings: Pick<ClientSettings, "notificationMode" | "notificationSoundEvents">,
  kind: "completion" | "input",
) {
  return (
    hasNotificationSound(settings.notificationMode) &&
    (kind === "input" || settings.notificationSoundEvents === "all")
  );
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

/**
 * How a chat's reply opens, for an alert. The server cuts the line first, and the half of a key or
 * of an address with its password left at the end no longer reads as one: that word goes.
 */
export function replyStart(preview: string | null | undefined): string {
  if (!preview) return "";
  const whole =
    preview.length < MESSAGE_PREVIEW_MAX_CHARS ? preview : preview.replace(/\s*[!-~]+…$/, "…");
  return whole === "…" ? "" : titleFromText(whole, MESSAGE_PREVIEW_MAX_CHARS);
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform?.() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge?.({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** Chats that finish or ask together make one sound: forty on top of each other are only loud. */
const SOUND_GAP_MS = 1_000;
let lastSound: { readonly kind: "completion" | "input"; readonly at: number } | undefined;

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
}

export async function playNotificationSound(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
) {
  // The desktop app may play without a gesture. It restarts for updates while nobody is there to
  // click, and must be heard after that too.
  if (window.desktopBridge) {
    audioContext ??= new AudioContext();
    await audioContext.resume().catch(() => undefined);
  }
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    let buffer = buffers.get(url);
    if (!buffer) {
      buffer = fetch(url)
        .then((response) => response.arrayBuffer())
        .then((data) => context.decodeAudioData(data));
      buffers.set(url, buffer);
    }
    const decoded = await buffer;
    if (!shouldPlay() || context.state !== "running") return;
    // An alert withdrawn while loading must not silence another one in the same burst.
    const at = performance.now();
    if (
      lastSound !== undefined &&
      at - lastSound.at < SOUND_GAP_MS &&
      (lastSound.kind === kind || kind === "completion")
    )
      return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    lastSound = { kind, at };
  } catch {
    buffers.delete(url);
  }
}
