import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as NetService from "@t3tools/shared/Net";
import { releaseLeftoverTailscaleServe } from "@t3tools/tailscale";

export const DEFAULT_DESKTOP_BACKEND_PORT = 3873;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

/** Whether nothing else listens on the port, on any address the server may be asked to use. */
export const isPortFree = Effect.fn("desktop.backendPort.isFree")(function* (port: number) {
  const net = yield* NetService.NetService;
  for (const host of DESKTOP_BACKEND_PORT_PROBE_HOSTS) {
    if (!(yield* net.canListenOnHost(port, host))) return false;
  }
  return true;
});

/** Reclaim a stale Tailscale listener after a crash so paired devices can reconnect. */
const usualPortLeftToTailscale = Effect.gen(function* () {
  const net = yield* NetService.NetService;
  if (!(yield* net.canListenOnHost(DEFAULT_DESKTOP_BACKEND_PORT, "127.0.0.1"))) return false;
  const released = yield* releaseLeftoverTailscaleServe({
    servePort: DEFAULT_DESKTOP_BACKEND_PORT,
    answers: (port) => net.hasListenerOnHost(port, "127.0.0.1"),
  });
  if (!released) return false;
  // Tailscale lets go a moment after its command returns.
  return yield* isPortFree(DEFAULT_DESKTOP_BACKEND_PORT).pipe(
    Effect.repeat({ until: (free) => free, times: 10, schedule: Schedule.spaced("100 millis") }),
  );
}).pipe(Effect.withSpan("desktop.backendPort.releaseLeftover"));

/** The first free port from the usual one up. */
export const findFreePort = Effect.gen(function* () {
  if (yield* isPortFree(DEFAULT_DESKTOP_BACKEND_PORT)) return DEFAULT_DESKTOP_BACKEND_PORT;
  if (yield* usualPortLeftToTailscale) return DEFAULT_DESKTOP_BACKEND_PORT;
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT + 1; port <= MAX_TCP_PORT; port += 1) {
    if (yield* isPortFree(port)) return port;
  }
  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
}).pipe(Effect.withSpan("desktop.backendPort.findFree"));
