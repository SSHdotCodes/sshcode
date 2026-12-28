// @effect-diagnostics nodeBuiltinImport:off - Effect has no address block list or low-level DNS/interface lookup.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

/** One resolved IP address checked against the local/private block list. */
export interface ResolvedPublicAddress {
  readonly address: string;
  readonly family: number;
}

/**
 * Resolves `host` once and returns its checked public addresses, or `undefined`
 * if it cannot be resolved or any answer is local, private, or belongs to this machine.
 */
export type PublicAddressChecker = (
  host: string,
) => Promise<ReadonlyArray<ResolvedPublicAddress> | undefined>;

/** This machine and its local networks, which previews and remote links must never reach. */
const LOCAL_ADDRESSES = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
}
// Also the IPv6 ranges that carry an IPv4 address a translator may route to
// without checking it: IPv4-compatible, local-use NAT64, and Teredo.
for (const [network, prefix] of [
  ["::", 96],
  // IPv4-translated (SIIT, RFC 2765), which a translator routes to the IPv4 address.
  ["::ffff:0:0:0", 96],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

const NAT64 = new NodeNet.BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");
const SIX_TO_FOUR = new NodeNet.BlockList();
SIX_TO_FOUR.addSubnet("2002::", 16, "ipv6");

/** The sixteen-bit groups of an IPv6 address, which may end in dotted IPv4. */
const ipv6Groups = (address: string) => {
  const bare = address.split("%", 1)[0]!;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(bare);
  const text = dotted
    ? `${bare.slice(0, dotted.index)}${((+dotted[1]! << 8) | +dotted[2]!).toString(16)}:${((+dotted[3]! << 8) | +dotted[4]!).toString(16)}`
    : bare;
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(fill).fill("0"), ...right].map((group) =>
    Number.parseInt(group, 16),
  );
};

/**
 * The IPv4 address a NAT64 or 6to4 address stands for, which a translator
 * will route to, so it is checked as well. Public NAT64 targets stay
 * reachable, as on IPv6-only networks.
 */
const embeddedIPv4 = (address: string) => {
  const at = NAT64.check(address, "ipv6") ? 6 : SIX_TO_FOUR.check(address, "ipv6") ? 1 : -1;
  if (at === -1) return undefined;
  const groups = ipv6Groups(address);
  const high = groups[at] ?? 0;
  const low = groups[at + 1] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
};

/** The addresses this machine's interfaces hold right now. */
const ownAddresses = () => {
  const own = new NodeNet.BlockList();
  for (const entry of Object.values(NodeOS.networkInterfaces()).flat()) {
    if (!entry) continue;
    const bare = entry.address.split("%", 1)[0] ?? "";
    if (bare.length === 0) continue;
    try {
      own.addAddress(bare, entry.family === "IPv6" ? "ipv6" : "ipv4");
    } catch {
      // Ignore unexpected interface address syntax rather than crashing checks.
    }
  }
  return own;
};

/**
 * Whether `address` belongs to a local network or to this machine itself,
 * including a public address one of its interfaces holds. Both lists match
 * IPv4-mapped IPv6 against their IPv4 entries. Any zone-scoped (`%zone`) or
 * unparseable address fails closed as local (L4).
 */
export const isLocalAddress = (address: string, family: number): boolean => {
  // RFC 4007 zone IDs (`%en0`, `%lo0`, etc.) scope to a local interface and make BlockList.check throw.
  if (address.includes("%")) return true;
  const bare = address.trim();
  if (bare.length === 0 || NodeNet.isIP(bare) === 0) return true;
  const type = family === 6 ? "ipv6" : "ipv4";
  try {
    if (LOCAL_ADDRESSES.check(bare, type) || ownAddresses().check(bare, type)) return true;
    const embedded = family === 6 ? embeddedIPv4(bare) : undefined;
    return embedded !== undefined && isLocalAddress(embedded, 4);
  } catch {
    return true;
  }
};

/**
 * The addresses to connect to for `host`, or undefined when any address it
 * resolves to is local. The caller connects only to addresses checked here,
 * so a name that later resolves elsewhere (DNS rebinding) changes nothing.
 * Never reads environment variables; tests replace this by dependency injection.
 */
export const publicAddresses: PublicAddressChecker = async (host: string) => {
  const ipFamily = NodeNet.isIP(host);
  const addresses = ipFamily
    ? [{ address: host, family: ipFamily }]
    : // `lookup` throws at once for a name with a null byte.
      await Promise.resolve()
        .then(() => NodeDnsPromises.lookup(host, { all: true, verbatim: true }))
        .catch(() => []);
  if (addresses.length === 0) return undefined;
  const local = addresses.some(({ address, family }) => isLocalAddress(address, family));
  return local ? undefined : addresses;
};

/**
 * Builds a Node `lookup` function pinned strictly to already-checked addresses,
 * preventing DNS rebinding between check time and socket connect time.
 */
export const createPinnedLookup =
  (addresses: ReadonlyArray<ResolvedPublicAddress>): NodeNet.LookupFunction =>
  (_host, options, callback) => {
    // Answers a moment later, as a real lookup does. Without a network the connection fails
    // while `tls.connect` still sets up its socket: it throws, and nobody hears the socket's
    // error, which ends the server.
    queueMicrotask(() => {
      if (typeof options === "object" && options !== null && options.all) {
        callback(
          null,
          addresses.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      const first = addresses[0];
      if (first === undefined) callback(new Error("There is no address to connect to."), "");
      else callback(null, first.address, first.family);
    });
  };
