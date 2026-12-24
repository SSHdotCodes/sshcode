import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as NetService from "@t3tools/shared/Net";

// The personal SSHCode starts its scan at 3773; starting elsewhere keeps each app on a
// stable port (and paired devices on the right server) whichever launches first.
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

/** The first free port from the usual one up. */
export const findFreePort = Effect.gen(function* () {
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    if (yield* isPortFree(port)) return port;
  }
  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
}).pipe(Effect.withSpan("desktop.backendPort.findFree"));
