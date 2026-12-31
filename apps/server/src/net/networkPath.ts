import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const usableAddress = (entry: { internal: boolean; address: string }) =>
  !entry.internal && !/^(?:fe[89ab][0-9a-f]:|169\.254\.)/iu.test(entry.address);

// Only a loopback interface (or a link-local address) means no public route. If the
// system cannot list interfaces, let the actual connection decide.
const networkAvailable = (includeVirtual: boolean) =>
  Effect.map(HostProcess.NetworkInterfaces, (interfaces) => {
    try {
      const devices = Object.entries(interfaces());
      if (!devices.some(([, addresses]) => addresses?.length)) return true;
      return devices.some(
        ([name, addresses]) =>
          (includeVirtual ||
            !/^(?:(?:tailscale|docker|utun|tun|tap|wg|vpn)\d*|br-[a-f0-9]{12}|veth[a-f0-9]+)$/iu.test(
              name,
            )) &&
          addresses?.some(usableAddress),
      );
    } catch {
      return true;
    }
  });

export const hasNetwork = networkAvailable(true);
// Tunnel and container addresses can outlive Wi-Fi. Use only as a hint after
// a public probe failed: a working VPN must still be tried.
export const hasUplink = networkAvailable(false);
