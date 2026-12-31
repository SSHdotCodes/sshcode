// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Native cookie expiry and file callbacks run outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { compactDecrypt, CompactEncrypt } from "jose";
import { parse } from "tldts";

// The browser has its own subkey. Neither browser needs the API key wrapping key.
export const browserPeerAccount = "sshcode.peer.preview.v1";
export const vaultServiceName = (stateDir: string) =>
  "codes.ssh.api-keys." + NodeCrypto.createHash("sha256").update(stateDir).digest("hex");
/** Where the installed app keeps saved keys. Commands that open the credential store use this fixed
 * place, never a folder their caller names. */
export const installedStateDir = (homeDirectory: string) =>
  NodePath.join(homeDirectory, ".sshcode", "userdata");
export const browserPeerKey = (pair: Uint8Array) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", pair, "", browserPeerAccount, 32)).toString(
    "base64url",
  );

export const browserPacketLimit = 4 * 1024 * 1024;
// An authenticated wire marker lets the SSH bridge refuse old outboxes
// without ever reading a cookie. Actual filtering is at both endpoints.
const header = { alg: "dir", enc: "A256GCM", typ: browserPeerAccount, localGoogle: true } as const;
export const browserPacketPrefix = Buffer.from(JSON.stringify(header)).toString("base64url") + "..";
export const browserStampPrefix = "local-google:";

const googleSite = (host: string) => /(?:^|\.)google\.com\.?$/i.test(host.trim());

/** Login cookies stay in the browser where the owner signed in. Checking
 * both the host and the optional Domain covers host-only browser records. */
export function googleSignInCookie(name: string, host: string, domain?: string) {
  // The dedicated account host also issues short-lived login challenges.
  const accountHost = /(?:^|\.)accounts\.google\.com\.?$/i;
  if (accountHost.test(host.trim()) || (domain !== undefined && accountHost.test(domain.trim())))
    return true;
  return (
    (googleSite(host) || (domain !== undefined && googleSite(domain))) &&
    /^(?:__Secure-[\w-]*PSID[\w-]*|(?:__Host-|__Secure-)?(?:[123]P)?(?:[LHOS]?SID(?:CC|TS|RTS)?|S?APISID|PSID|GAPS|ACCOUNT_CHOOSER))$/i.test(
      name.trim(),
    )
  );
}

const outgoing = "preview-out.bin";
const incoming = "preview-in.bin";
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
const owned = (stat: NodeFS.Stats) => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
const directory = async (state: string) => {
  const path = NodePath.join(state, "secrets");
  const stat = await NodeFSP.lstat(path);
  if (!stat.isDirectory() || !owned(stat)) throw new Error("Private folder required");
  return path;
};
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const validPacket = (token: string) =>
  token.length >= 64 &&
  token.length <= browserPacketLimit &&
  /^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
const readPacket = async (state: string, name: string, recoverDamaged = false) => {
  const path = NodePath.join(await directory(state), name);
  const file = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch((error) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !owned(stat) || stat.size > browserPacketLimit)
      throw new Error("Invalid browser packet");
    const packet = await file.readFile("utf8");
    if (!validPacket(packet)) {
      if (recoverDamaged) return null;
      throw new Error("Invalid browser packet");
    }
    return packet;
  } finally {
    await file.close();
  }
};
const writePacket = async (state: string, name: string, packet: string) => {
  if (!validPacket(packet)) throw new Error("Invalid browser packet");
  const dir = await directory(state);
  const temp = NodePath.join(dir, "." + NodeCrypto.randomUUID() + ".tmp");
  const file = await NodeFSP.open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(packet);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(temp, NodePath.join(dir, name));
  } finally {
    await NodeFSP.unlink(temp).catch(() => undefined);
  }
};

// The transport sees only sealed packets. Profile contents never appear in status.
const packetStamp = async (state: string, name: string) => {
  try {
    const file = await NodeFSP.lstat(NodePath.join(await directory(state), name), {
      bigint: true,
    });
    return String(file.mtimeNs) + "-" + String(file.ino);
  } catch (error) {
    if (!missing(error)) throw error;
    return "";
  }
};
export const browserOutboxStamp = (state: string) => packetStamp(state, outgoing);
export const browserOutbox = (state: string) => readPacket(state, outgoing);
export const deliverBrowserPacket = (state: string, packet: string) =>
  writePacket(state, incoming, packet);

const Cookie = Schema.Struct({
  name: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  value: Schema.String,
  expires: Schema.Number,
  secure: Schema.Boolean,
  httpOnly: Schema.Boolean,
  sameSite: Schema.Literals(["Lax", "None", "Strict"]),
});
export type ProfileCookie = typeof Cookie.Type & { readonly partitionKey?: string };
export interface BrowserProfilePort {
  /** Chromium can apply an entire delivery before taking a single durable snapshot. */
  readonly batch?: boolean;
  readonly flush?: () => Promise<void>;
  readonly read: () => Promise<readonly ProfileCookie[]>;
  readonly apply: (
    remove: readonly ProfileCookie[],
    put: readonly ProfileCookie[],
  ) => Promise<void>;
}
const Host = Schema.Literals(["Mac", "Remote"]);
type Host = typeof Host.Type;
const Site = Schema.Struct({
  profile: Schema.String,
  site: Schema.String,
  Mac: Schema.Int,
  Remote: Schema.Int,
  at: Schema.Int,
  by: Host,
  cookies: Schema.Array(Cookie),
});
type Site = typeof Site.Type;
const packet = Schema.fromJsonString(
  Schema.Struct({
    from: Host,
    sites: Schema.Array(Site),
  }),
);
const decode = Schema.decodeUnknownSync(packet);
const encode = Schema.encodeSync(packet);
const siteId = (profile: string, site: string) => JSON.stringify([profile, site]);
const cookieId = (c: ProfileCookie) => JSON.stringify([c.domain, c.path, c.name]);

// One login can span several host-only and domain cookies. Move one site's
// persistent HTTPS state together, never combining two different accounts.
// Ignore local apps, SSHCode sessions, temporary and third-party partitions.
function eligible(c: ProfileCookie, now: number) {
  if (
    // Do not share even a Google site tombstone. A direct sign-in (or
    // sign-out) on one browser must never affect another browser.
    googleSite(c.domain) ||
    !c.secure ||
    c.partitionKey !== undefined ||
    !Number.isFinite(c.expires) ||
    Math.floor(c.expires) * 1000 <= now ||
    !c.path.startsWith("/") ||
    !/^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(c.domain) ||
    !/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(c.name) ||
    /^t3_session(?:_|$)/i.test(c.name) ||
    !(c.httpOnly || /session|token|auth|csrf|xsrf|^(?:sid|ct0|__host-|__secure-)/i.test(c.name)) ||
    /[\p{Cc};]/u.test(c.value + c.path)
  )
    return;
  const { domain, isIcann, isPrivate } = parse(c.domain.replace(/^\./, ""), {
    allowPrivateDomains: true,
  });
  if (
    !domain ||
    !(isIcann || isPrivate) ||
    /(?:^|\.)(?:ts\.net|t3\.codes|ssh\.codes)$/.test(c.domain)
  )
    return;
  return domain;
}
function group(cookies: readonly ProfileCookie[], now: number) {
  const sites = new Map<string, ProfileCookie[]>();
  for (const c of cookies) {
    const site = eligible(c, now);
    if (!site) continue;
    const group = sites.get(site) ?? [];
    group.push({
      name: c.name,
      domain: c.domain,
      path: c.path,
      value: c.value,
      expires: Math.floor(c.expires),
      secure: true,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
    });
    sites.set(site, group);
  }
  for (const [id, values] of sites) {
    if (!values.some((c) => c.httpOnly || /session|token|auth|^sid$|^__host-/i.test(c.name))) {
      sites.delete(id);
    } else values.sort((a, b) => (cookieId(a) < cookieId(b) ? -1 : 1));
  }
  return sites;
}

const same = (a: readonly ProfileCookie[], b: readonly ProfileCookie[]) =>
  a.length === b.length &&
  a.every((c, i) => {
    const d = b[i]!;
    return (
      cookieId(c) === cookieId(d) &&
      c.value === d.value &&
      c.expires === d.expires &&
      c.sameSite === d.sameSite &&
      c.httpOnly === d.httpOnly &&
      c.secure === d.secure
    );
  });

// Take a causally newer write. On disconnected edits, sign-out wins, then
// modification time. Joining both counters makes repeated delivery a no-op.
function reconcile(a: Site | undefined, b: Site | undefined): Site | undefined {
  if (!a || !b) return a ?? b;
  if (a.Mac >= b.Mac && a.Remote >= b.Remote) return a;
  if (b.Mac >= a.Mac && b.Remote >= a.Remote) return b;
  const preferA =
    !a.cookies.length !== !b.cookies.length
      ? !a.cookies.length
      : a.at !== b.at
        ? a.at > b.at
        : a.by > b.by;
  return {
    ...(preferA ? a : b),
    Mac: Math.max(a.Mac, b.Mac),
    Remote: Math.max(a.Remote, b.Remote),
  };
}
const open = async (box: string | null, from: Host, key: Uint8Array) => {
  const result = new Map<string, Site>();
  if (!box) return result;
  const { plaintext, protectedHeader } = await compactDecrypt(box, key, {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  const data = decode(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  if (protectedHeader.typ !== browserPeerAccount || data.from !== from)
    throw new Error("Invalid peer");
  // Legacy packets may still be waiting on either machine after an upgrade.
  for (const s of data.sites) {
    if (googleSite(s.site) || s.cookies.some((c) => googleSite(c.domain))) continue;
    result.set(siteId(s.profile, s.site), s);
  }
  return result;
};

const seal = async (sites: ReadonlyMap<string, Site>, from: Host, key: Uint8Array) => {
  const plain = encode({ from, sites: [...sites.values()] });
  return new CompactEncrypt(new TextEncoder().encode(plain))
    .setProtectedHeader(header)
    .encrypt(key);
};

// Re-enrollment must preserve unacknowledged sign-outs. A crash after the
// packet rename but before the vault write is safe to retry with the same key.
export async function rewrapBrowserPacket(box: string, from: Host, oldKey: string, newKey: string) {
  const next = Buffer.from(newKey, "base64url");
  try {
    const sites = await open(box, from, Buffer.from(oldKey, "base64url"));
    return await seal(sites, from, next);
  } catch {
    const sites = await open(box, from, next);
    return box.startsWith(browserPacketPrefix) ? box : seal(sites, from, next);
  }
}

interface CookieChange {
  readonly remove: ProfileCookie[];
  readonly put: ProfileCookie[];
  readonly applied: () => void;
}

const protectedCookies = (current: readonly ProfileCookie[], now: number) =>
  new Set(current.filter((c) => !eligible(c, now)).map(cookieId));

function planChange(
  here: readonly ProfileCookie[],
  target: readonly ProfileCookie[],
  protectedIds: ReadonlySet<string>,
  applied: () => void,
): CookieChange | undefined {
  const put = target.filter((c) => !here.some((d) => same([c], [d])));
  const remove = here.filter((c) => !target.some((d) => cookieId(c) === cookieId(d)));
  // Never turn a same-name session/partitioned cookie into a persistent one.
  if (put.some((c) => protectedIds.has(cookieId(c)))) return;
  return { put, remove, applied };
}

// Most imports touch hundreds of sites. A rejected site must not block other sites,
// and a failed write must never advance that site's delivery receipt.
async function applyChanges(port: BrowserProfilePort, pending: CookieChange[]) {
  const apply = async (items: CookieChange[]): Promise<number> => {
    try {
      await port.apply(
        items.flatMap((c) => c.remove),
        items.flatMap((c) => c.put),
      );
    } catch {
      if (items.length === 1) return 0;
      const half = Math.floor(items.length / 2);
      return (await apply(items.slice(0, half))) + (await apply(items.slice(half)));
    }
    for (const change of items) change.applied();
    return items.length;
  };
  if (pending.length === 0) return 0;
  let count = 0;
  if (port.batch) count = await apply(pending);
  else for (const change of pending) count += await apply([change]);
  // A disk failure is not a rejected cookie. Never bisect a failed save into
  // hundreds of writes, or acknowledge a change before its state is durable.
  if (count > 0) await port.flush?.();
  return count;
}

export interface BrowserProfileBinding {
  readonly ready: Promise<void>;
  readonly changed: () => void;
  readonly refresh?: () => Promise<void>;
  readonly close: () => void;
}

// This binding only observes atomic mailbox replacements while a profile is open.
// A navigation can also check the stamps directly to beat a delayed filesystem event.
function observeDelivery(state: string, files: readonly string[], changed: () => void) {
  let watcher: NodeFS.FSWatcher | undefined;
  let closed = false;
  const start = directory(state)
    .then((dir) => NodeFSP.realpath(dir))
    .then((dir) => {
      if (closed) return;
      watcher = NodeFS.watch(dir, { persistent: false }, (_event, name) => {
        if (!name || files.includes(name)) changed();
      });
      watcher.on("error", () => watcher?.close());
    })
    .catch(() => undefined);
  const stamp = () =>
    Promise.all(files.map((file) => packetStamp(state, file))).then((parts) => parts.join("/"));
  return {
    start,
    stamp,
    close: () => {
      closed = true;
      watcher?.close();
    },
  };
}

export class BrowserPeer {
  private queue = Promise.resolve();
  // A busy page can issue many fetches without ever changing a login.
  // An in-memory fingerprint keeps those events out of Keychain and the disk.
  private readonly recent = new WeakMap<BrowserProfilePort, string>();
  private readonly salt = NodeCrypto.randomBytes(32);
  private readonly state: string;
  private readonly machine: Host;
  private readonly loadKey: () => Promise<string | null | undefined>;
  constructor(state: string, machine: Host, loadKey: () => Promise<string | null | undefined>) {
    this.state = state;
    this.machine = machine;
    this.loadKey = loadKey;
  }

  // Serialize all profiles in this process. Do not expose cookie parsing,
  // Keychain or browser errors (those can contain the entire input).
  update(profile: string, port: BrowserProfilePort | null, activity = false) {
    if (!profile || profile === "incognito") return Promise.resolve();
    return this.sync(profile, port, activity).then(() => undefined);
  }

  private sync(profile: string, port: BrowserProfilePort | null, activity: boolean) {
    const result = this.queue.then(() => this.merge(profile, port, activity)).catch(() => false);
    this.queue = result.then(() => undefined);
    return result;
  }

  private async merge(profile: string, port: BrowserProfilePort | null, activity: boolean) {
    if (!profile || profile === "incognito") return false;
    const current = port ? await port.read() : [];
    const now = Date.now();
    const local = group(current, now);
    const digest = NodeCrypto.createHmac("sha256", this.salt)
      .update(JSON.stringify([...local]))
      .digest("hex");
    if (port && activity && this.recent.get(port) === digest) return true;
    if (port) this.recent.delete(port);
    const raw = await this.loadKey();
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return false;
    const key = Buffer.from(raw, "base64url");
    const host = this.machine;
    // Another process can finish an old-key write after re-enrollment.
    // Rebuild only unreadable ciphertext from current browser state. A bad
    // file owner/link or I/O failure still aborts the write.
    const localPacket = await readPacket(this.state, outgoing, true);
    const previous = await open(localPacket, host, key).catch(() => new Map<string, Site>());
    const other = await readPacket(this.state, incoming)
      .then((box) => open(box, host === "Mac" ? "Remote" : "Mac", key))
      .catch(() => new Map<string, Site>());
    const domains = new Set(local.keys());
    for (const map of [previous, other]) {
      for (const s of map.values()) if (s.profile === profile) domains.add(s.site);
    }
    const protectedIds = protectedCookies(current, now);
    const pending: CookieChange[] = [];
    // Rewrite a pre-upgrade outbox after local filtering, even if the
    // remaining sites were unchanged. Never clear the actual browser jar.
    let changed = Boolean(localPacket && !localPacket.startsWith(browserPacketPrefix));
    let stable = true;
    let complete = true;
    let edited = false;
    for (const site of domains) {
      const id = siteId(profile, site);
      const before = previous.get(id);
      const remote = other.get(id);
      const here = local.get(site) ?? [];
      let next = before;
      // A cookie that only ran out is no edit: as one, it would undo a newer sign-in on the
      // other computer.
      if (!same(here, group(before?.cookies ?? [], now).get(site) ?? [])) {
        edited = true;
        next = {
          profile,
          site,
          Mac: before?.Mac ?? 0,
          Remote: before?.Remote ?? 0,
          at: now,
          by: host,
          cookies: here,
          [host]: (before?.[host] ?? 0) + 1,
        };
      }
      next = reconcile(next, remote);
      if (!next || next === before) continue;
      // An explicit clear covers unopened profiles too. An expired login is dropped on
      // arrival rather than get a fresh lifetime, which is no edit of this computer either.
      const target = port ? (group(next.cookies, now).get(site) ?? []) : [];
      if (!same(target, next.cookies)) {
        next = port
          ? { ...next, cookies: target }
          : { ...next, cookies: target, at: now, by: host, [host]: next[host] + 1 };
      }
      if (port && !same(here, target)) {
        stable = false;
        const change = planChange(here, target, protectedIds, () => previous.set(id, next));
        if (change) pending.push(change);
        else complete = false;
        continue;
      }
      previous.set(id, next);
      changed = true;
    }
    if (port) {
      const applied = await applyChanges(port, pending);
      if (applied > 0) changed = true;
      if (applied < pending.length) complete = false;
    }
    if (changed) {
      // Told to the other computer but lost here in a crash, a sign-in would read as a sign-out.
      if (edited) await port?.flush?.();
      const box = await seal(previous, host, key);
      if ((await this.loadKey()) !== raw) return false;
      await writePacket(this.state, outgoing, box);
    }
    if (port && stable) this.recent.set(port, digest);
    return complete;
  }

  // The initial merge uses only local files. Observe atomic replacements
  // while this profile is open, with no background browser or timer at idle.
  attach(profile: string, port: BrowserProfilePort): BrowserProfileBinding {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let pendingPeer = false;
    let pendingLocal = false;
    const schedule = () => {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        const peer = pendingPeer;
        const local = pendingLocal;
        pendingPeer = false;
        pendingLocal = false;
        if (peer) void refresh(local);
        else if (local) void this.update(profile, port, true);
      }, 350);
      timer.unref();
    };
    const changed = () => {
      pendingLocal = true;
      schedule();
    };
    const delivery = observeDelivery(this.state, [incoming, "api-key-enroll.bin"], () => {
      pendingPeer = true;
      schedule();
    });
    let seen: string | undefined;
    let refreshing: Promise<void> = Promise.resolve();
    const refresh = (force = false) => {
      refreshing = refreshing.then(async () => {
        if (closed) return;
        const stamp = await delivery.stamp().catch(() => undefined);
        if (!force && stamp !== undefined && stamp === seen) return;
        if (!closed) seen = (await this.sync(profile, port, false)) ? stamp : undefined;
      });
      return refreshing;
    };
    const initial = delivery.start.then(() => refresh());
    // With a delivery waiting, revocation must win the race to the first
    // request. A new, empty mailbox need not wait on a slow credential store,
    // but the directory watch is always attached before `ready` resolves.
    const ready = delivery.start.then(() =>
      directory(this.state)
        .then((dir) => NodeFSP.lstat(NodePath.join(dir, incoming)))
        .then(
          () => initial,
          (error) => {
            if (!missing(error)) return initial;
            return new Promise<void>((resolve) => {
              const limit = setTimeout(() => {
                if (!pendingPeer) resolve();
              }, 180);
              limit.unref();
              void initial.finally(() => {
                clearTimeout(limit);
                resolve();
              });
            });
          },
        ),
    );
    return {
      ready,
      changed,
      refresh,
      close() {
        closed = true;
        if (timer) clearTimeout(timer);
        delivery.close();
      },
    };
  }
}

// Electron alone owns the Mac half of the two-computer journal. Treating a
// second, initially empty Chromium profile as that writer would publish mass
// sign-outs. Consume authenticated updates locally, remembering only the site
// counters so reopening a tab cannot replay an import after a local sign-out.
export class MacBrowserImports {
  private queue = Promise.resolve();
  private readonly state: string;
  private readonly loadKey: () => Promise<string | null | undefined>;
  constructor(state: string, loadKey: () => Promise<string | null | undefined>) {
    this.state = state;
    this.loadKey = loadKey;
  }

  private enqueue<A>(job: () => Promise<A>) {
    const result = this.queue.then(job);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  clear(profile: string) {
    return this.enqueue(() => this.consume(profile, null));
  }

  attach(profile: string, port: BrowserProfilePort, warn: () => void): BrowserProfileBinding {
    let closed = false;
    let applied: string | undefined;
    const delivery = observeDelivery(this.state, [outgoing, incoming], () => void refresh());
    const refresh = () =>
      this.enqueue(async () => {
        if (closed) return;
        const stamp = await delivery.stamp();
        if (closed || stamp === applied) return;
        await this.consume(profile, port);
        applied = stamp;
      }).catch(() => warn());
    return {
      ready: delivery.start.then(refresh),
      refresh,
      changed: () => undefined,
      close: () => {
        closed = true;
        delivery.close();
      },
    };
  }

  private async consume(profile: string, port: BrowserProfilePort | null) {
    if (!profile || profile === "incognito") return;
    const box = await browserOutbox(this.state).catch((error) => {
      if (!missing(error)) throw error;
      return null;
    });
    if (!box) return;
    const raw = await this.loadKey();
    if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) throw new Error("Browser pairing unavailable");
    const key = Buffer.from(raw, "base64url");
    const source = await open(box, "Mac", key);
    // Honor a newer remote sign-out even if Electron has not reopened this profile yet.
    const incomingBox = await readPacket(this.state, incoming);
    const other = await open(incomingBox, "Remote", key);
    const receiptKey = Buffer.from(
      NodeCrypto.hkdfSync("sha256", key, "", "sshcode.mac-preview.receipt.v1/" + profile, 32),
    );
    const name =
      "preview-applied-" +
      NodeCrypto.createHash("sha256").update(receiptKey).digest("hex") +
      ".bin";
    const receipt = await open(await readPacket(this.state, name), "Mac", receiptKey);
    const fresh: Site[] = [];
    for (const [id, site] of source) {
      if (site.profile !== profile) continue;
      const next = reconcile(site, other.get(id))!;
      const prior = receipt.get(id);
      if (
        prior &&
        (prior.Mac > next.Mac ||
          prior.Remote > next.Remote ||
          (prior.Mac === next.Mac && prior.Remote === next.Remote))
      )
        continue;
      fresh.push(next);
    }
    if (fresh.length === 0) return;
    const current = port ? await port.read() : [];
    const now = Date.now();
    const local = group(current, now);
    const protectedIds = protectedCookies(current, now);
    const pending: CookieChange[] = [];
    let applied = 0;
    for (const site of fresh) {
      const record = () => {
        receipt.set(siteId(profile, site.site), { ...site, cookies: [] });
        applied++;
      };
      const here = local.get(site.site) ?? [];
      const target = group(site.cookies, now).get(site.site) ?? [];
      if (!port || same(here, target)) {
        record();
        continue;
      }
      const change = planChange(here, target, protectedIds, record);
      if (change) pending.push(change);
    }
    if ((await this.loadKey()) !== raw) throw new Error("Browser pairing changed");
    if (port) await applyChanges(port, pending);
    if (applied) await writePacket(this.state, name, await seal(receipt, "Mac", receiptKey));
    if (applied < fresh.length) throw new Error("Browser profile partially applied");
  }
}
