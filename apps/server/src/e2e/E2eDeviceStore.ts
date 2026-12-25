import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { NoiseIdentity } from "@t3tools/shared/e2e/noise";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const STATIC = "e2e-static-x25519";
const CURRENT = "e2e-devices";
const PREVIOUS = "e2e-devices-prev";
const CONNECTED_DEVICES = "e2e-connected-devices";
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const primitives = nodeNoisePrimitives;

export const deviceIdPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/**
 * A new device ID. It is typed after `e2e remove`, where a leading "-" reads as a flag, so
 * an ID that begins with one (1 in 64) is drawn again.
 */
export const newDeviceId = (randomBytes: (size: number) => Uint8Array): string => {
  let id = "";
  for (let attempt = 0; attempt < 16; attempt += 1) {
    id = Buffer.from(randomBytes(16)).toString("base64url");
    if (!id.startsWith("-")) break;
  }
  return id;
};
const publicKeyPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const IsoTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
  Schema.makeFilter((value) => Option.isSome(DateTime.make(value))),
);
export const DeviceKind = Schema.Literals(["ios", "android", "desktop", "web", "server"]);
export const DeviceLabel = Schema.String.check(
  Schema.isBetweenLength(1, 160),
  // Labels appear in terminals and streamed control messages.
  Schema.isPattern(/^(?!\s*$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
);
const Device = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(deviceIdPattern)),
  publicKey: Schema.String.check(Schema.isPattern(publicKeyPattern)),
  label: DeviceLabel,
  kind: DeviceKind,
  codeOrigin: Schema.optional(Schema.String),
  enrolledAt: IsoTimestamp,
  enrolledVia: Schema.Literals(["qr", "typed", "key"]),
});
export type Device = typeof Device.Type;
type DeviceInput = Pick<Device, "label" | "kind" | "codeOrigin" | "enrolledVia">;

export const PlainSession = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  label: Schema.String,
  issuedAt: IsoTimestamp,
  expiresAt: Schema.NullOr(IsoTimestamp),
});
export const PlainLink = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  issuedAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
});
type PlainSession = typeof PlainSession.Type;
type PlainLink = typeof PlainLink.Type;
const Policy = Schema.Struct({
  require: Schema.Boolean,
  requireOnAt: Schema.NullOr(IsoTimestamp),
  revokedAt: Schema.NullOr(IsoTimestamp),
  notValidBefore: Schema.NullOr(IsoTimestamp),
  plainSessions: Schema.Array(PlainSession),
  plainLinks: Schema.Array(PlainLink),
  allowedWebOrigins: Schema.Array(Schema.String),
  outboundPlaintextAllowed: Schema.Array(Schema.String),
  guestsAllowed: Schema.Boolean,
});
type Policy = typeof Policy.Type;
const Document = Schema.Struct({
  ...Policy.fields,
  v: Schema.Literal(2),
  generation: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  recoveryVersion: Schema.optional(Schema.Literal(1)),
  staticKeyId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  devices: Schema.Array(Device),
});
type Document = typeof Document.Type;

export type DeviceChange = {
  readonly t: "devices-changed";
  readonly change:
    | "added"
    | "removed"
    | "require-on"
    | "require-off"
    | "reset"
    | "web-origin-added"
    | "web-origin-removed"
    | "guests-on"
    | "outside-agents-on"
    | "plaintext-allowed";
  readonly label: string;
  readonly at: string;
  readonly deviceId?: string;
};

// A restart is enough after a save that failed, as on a full disk; a reset forgets every phone.
const LOCKED_NOTICE =
  "End-to-end keys can't be read. Remote access is off. Restart SSHCode; if that doesn't help, reset end-to-end identity.";
/** Locked with require mode off: logins keep working, only encrypted connections stop. */
const LOCKED_OPEN_NOTICE =
  "End-to-end keys can't be read. Encrypted connections are off. Restart SSHCode; if that doesn't help, reset end-to-end identity.";
const DEGRADED_NOTICE =
  "End-to-end settings were restored from a backup copy. Unencrypted logins on this Mac were signed out.";
const RESTORED_NOTICE = "End-to-end settings were restored from a backup copy.";

export type StoreState = State;
type State =
  | {
      readonly status: "locked";
      readonly require: true;
      /**
       * Whether the owner had require mode on, as far as this server can tell: from any copy
       * of the settings it could still read, or from its state when it locked. Only then does
       * a locked store refuse logins (`E2eRequire.policyOf`); with require mode off, unreadable
       * keys stop encrypted connections and nothing else.
       */
      readonly requireWasOn: boolean;
      readonly notice: string;
    }
  | {
      readonly status: "normal" | "degraded";
      readonly require: boolean;
      readonly notice?: string;
      readonly document: Document;
    };

export class DeviceStoreError extends Schema.TaggedError<DeviceStoreError>()("DeviceStoreError", {
  reason: Schema.Literals([
    "locked",
    "persist",
    "key-conflict",
    "invalid-device",
    "no-encrypted-client",
  ]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "locked":
        return LOCKED_NOTICE;
      case "persist":
        return "End-to-end settings could not be saved.";
      case "key-conflict":
        return "This device key is unavailable.";
      case "invalid-device":
        return "Invalid device.";
      case "no-encrypted-client":
        return "Open this computer on your phone once before turning this on.";
    }
  }
}

export class E2eDeviceStore extends Context.Service<
  E2eDeviceStore,
  {
    readonly state: Effect.Effect<State>;
    readonly requireState: Effect.Effect<"on" | "off" | "locked">;
    readonly changes: Stream.Stream<DeviceChange>;
    readonly awaitInvalidation: (
      deviceId: string,
    ) => Effect.Effect<"device-removed" | "server-error">;
    readonly withIdentity: <A>(
      use: (identity: NoiseIdentity) => A,
    ) => Effect.Effect<A, DeviceStoreError>;
    readonly findDevice: (key: Uint8Array) => Effect.Effect<Device | undefined, DeviceStoreError>;
    readonly addDevice: (
      key: Uint8Array,
      input: DeviceInput,
      checks: {
        readonly hasLiveGrant: (key: Uint8Array) => boolean;
        readonly identity?: NoiseIdentity;
        readonly allow?: (policy: Policy) => boolean;
      },
    ) => Effect.Effect<Device, DeviceStoreError>;
    readonly removeDevice: (id: string) => Effect.Effect<boolean, DeviceStoreError>;
    readonly reset: Effect.Effect<void, DeviceStoreError>;
    readonly updatePolicy: (
      update: (current: Policy) => Partial<Policy>,
    ) => Effect.Effect<void, DeviceStoreError>;
    readonly setPlainSession: (
      id: string,
      session: PlainSession | null,
    ) => Effect.Effect<void, DeviceStoreError>;
    readonly setPlainLink: (
      id: string,
      link: PlainLink | null,
    ) => Effect.Effect<void, DeviceStoreError>;
    readonly prunePlaintext: Effect.Effect<void, DeviceStoreError>;
    readonly outsideAgentsEnabled: Effect.Effect<void>;
    readonly noteDeviceEncryptedConnection: (deviceId: string) => Effect.Effect<void>;
    readonly hasVerifiedEncryptedDevice: Effect.Effect<boolean>;
  }
>()("t3/e2e/E2eDeviceStore") {}

const decodeDocument = Schema.decodeUnknownOption(Document, { onExcessProperty: "error" });
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeDocument = Schema.encodeOption(Schema.fromJsonString(Document));
const decodeConnectedDevices = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeConnectedDevices = Schema.encodeOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const isDevice = Schema.is(Device);
const isPolicy = Schema.is(Policy);

/** Whether a stored copy says require mode is on, read even from one this build cannot use. */
function readRequire(raw: Uint8Array | undefined): boolean {
  if (raw === undefined) return false;
  try {
    const value = Option.getOrUndefined(
      decodeJson(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    return typeof value === "object" && value !== null && "require" in value
      ? value.require === true
      : false;
  } catch {
    return false;
  }
}

function readDocument(raw: Uint8Array | undefined) {
  if (raw === undefined) return undefined;
  try {
    const value = Option.getOrUndefined(
      decodeJson(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    if (
      typeof value === "object" &&
      value !== null &&
      "v" in value &&
      typeof value.v === "number" &&
      value.v > 2
    )
      return "newer" as const;
    const doc = Option.getOrNull(decodeDocument(value));
    if (!doc) return null;
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const device of doc.devices) {
      if (
        ids.has(device.id) ||
        keys.has(device.publicKey) ||
        !isCanonicalPublicKey(Buffer.from(device.publicKey, "base64url")) ||
        (device.kind === "web") !== (device.codeOrigin !== undefined)
      )
        return null;
      ids.add(device.id);
      keys.add(device.publicKey);
    }
    return doc;
  } catch {
    return null;
  } finally {
    raw.fill(0);
  }
}

// X25519 implementations can accept aliases of a public key. Store one canonical encoding.
function isCanonicalPublicKey(key: Uint8Array): boolean {
  if (key.length !== 32 || key[31]! > 0x7f) return false;
  return key[31] !== 0x7f || key[0]! < 0xed || !key.subarray(1, 31).every((byte) => byte === 0xff);
}

function keyId(identity: NoiseIdentity) {
  return Buffer.from(primitives.hash(identity.publicKey()).subarray(0, 8)).toString("hex");
}

function emptyDocument(staticKeyId: string, at: string | null): Document {
  return {
    v: 2,
    generation: 1,
    staticKeyId,
    require: at !== null,
    requireOnAt: at,
    revokedAt: null,
    notValidBefore: at,
    plainSessions: [],
    plainLinks: [],
    allowedWebOrigins: [],
    outboundPlaintextAllowed: [],
    guestsAllowed: false,
    devices: [],
  };
}

function policyNotices(before: Policy, after: Policy) {
  const notices: Array<Pick<DeviceChange, "change" | "label">> = [];
  if (before.require !== after.require) {
    notices.push({ change: after.require ? "require-on" : "require-off", label: "" });
  }
  for (const label of after.allowedWebOrigins) {
    if (!before.allowedWebOrigins.includes(label))
      notices.push({ change: "web-origin-added", label });
  }
  for (const label of before.allowedWebOrigins) {
    if (!after.allowedWebOrigins.includes(label))
      notices.push({ change: "web-origin-removed", label });
  }
  if (after.guestsAllowed && !before.guestsAllowed)
    notices.push({ change: "guests-on", label: "" });
  for (const label of after.outboundPlaintextAllowed) {
    if (!before.outboundPlaintextAllowed.includes(label))
      notices.push({ change: "plaintext-allowed", label });
  }
  return notices;
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const mutex = yield* Semaphore.make(1);
  const changes = yield* PubSub.sliding<DeviceChange>(128);
  const stateChanges = yield* PubSub.sliding<void>(1);
  let identity: NoiseIdentity | undefined;
  let connectedDeviceIds = new Set<string>();
  const lockedState = (requireWasOn: boolean): State => ({
    status: "locked",
    require: true,
    requireWasOn,
    notice: requireWasOn ? LOCKED_NOTICE : LOCKED_OPEN_NOTICE,
  });
  let state: State = lockedState(false);
  const setState = (next: State) => {
    state = next;
    PubSub.publishUnsafe(stateChanges, undefined);
  };
  /** `requireOn`: require mode in the settings a failed write was replacing or installing. */
  const lock = (requireOn = false) => {
    const wasUnlocked = state.status !== "locked";
    const requireWasOn =
      requireOn || (state.status === "locked" ? state.requireWasOn : state.require);
    identity?.close();
    identity = undefined;
    setState(lockedState(requireWasOn));
    // Locked keys mean require is on: listeners (remote links) act at once, not on their next pass.
    if (wasUnlocked)
      PubSub.publishUnsafe(changes, {
        t: "devices-changed",
        change: "require-on",
        label: "",
        at: DateTime.formatIso(DateTime.nowUnsafe()),
      });
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => lock()).pipe(
      Effect.andThen(PubSub.shutdown(changes)),
      Effect.andThen(PubSub.shutdown(stateChanges)),
    ),
  );

  const read = (name: string, privateMaxBytes: number) =>
    secrets.get(name, { privateMaxBytes }).pipe(Effect.map(Option.getOrUndefined));
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const persist = Effect.fnUntraced(function* (doc: Document) {
    const persistError = new DeviceStoreError({ reason: "persist" });
    const document = { ...doc, recoveryVersion: 1 as const };
    const encoded = encodeDocument(document);
    if (Option.isNone(encoded)) return yield* persistError;
    const bytes = new TextEncoder().encode(encoded.value);
    yield* (
      bytes.length > MAX_DOCUMENT_BYTES
        ? Effect.fail(persistError)
        : secrets.set(CURRENT, bytes, { durable: true }).pipe(
            // Keep the prior committed backup until its replacement can be installed atomically.
            Effect.andThen(secrets.set(PREVIOUS, bytes, { durable: true })),
            Effect.mapError(() => persistError),
          )
    ).pipe(Effect.ensuring(Effect.sync(() => bytes.fill(0))));
    return document;
  });

  const persistConnectedDevices = (ids: ReadonlySet<string>) => {
    const encoded = encodeConnectedDevices([...ids]);
    if (Option.isNone(encoded)) return Effect.void;
    const bytes = new TextEncoder().encode(encoded.value);
    return secrets
      .set(CONNECTED_DEVICES, bytes, { durable: true })
      .pipe(Effect.ensuring(Effect.sync(() => bytes.fill(0))), Effect.ignore);
  };

  const writeNewIdentity = Effect.fnUntraced(function* (reset: boolean) {
    const raw = primitives.randomBytes(32);
    const generated = yield* Effect.try({
      try: () => new NoiseIdentity(primitives, raw),
      catch: () => {
        raw.fill(0);
        return new DeviceStoreError({ reason: "persist" });
      },
    });
    return yield* Effect.gen(function* () {
      // A reset wipes keys and enrolled devices, so it always leaves require mode off
      // to avoid locking the owner out with zero enrolled devices or phones.
      const staticKeyId = keyId(generated);
      const replacement =
        state.status === "locked"
          ? emptyDocument(staticKeyId, null)
          : {
              ...state.document,
              generation: state.document.generation + 1,
              staticKeyId,
              require: false,
              requireOnAt: null,
              revokedAt: null,
              notValidBefore: null,
              plainSessions: [],
              plainLinks: [],
              devices: [],
            };
      yield* (
        reset ? secrets.set(STATIC, raw, { durable: true }) : secrets.create(STATIC, raw)
      ).pipe(Effect.mapError(() => new DeviceStoreError({ reason: "persist" })));
      const document = yield* persist(replacement);
      identity?.close();
      identity = generated;
      connectedDeviceIds = new Set();
      if (reset) yield* persistConnectedDevices(connectedDeviceIds);
      setState({ status: "normal", require: document.require, document });
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          generated.close();
          lock();
        }),
      ),
      Effect.ensuring(Effect.sync(() => raw.fill(0))),
    );
  });

  yield* read(CONNECTED_DEVICES, 64 * 1024).pipe(
    Effect.map((bytes) => {
      if (bytes === undefined) return;
      try {
        const decoded = decodeConnectedDevices(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
        if (Option.isSome(decoded)) {
          connectedDeviceIds = new Set(decoded.value);
        }
      } catch {
        // Best-effort tracking only; missing or invalid bytes start empty.
      } finally {
        bytes.fill(0);
      }
    }),
    Effect.ignore,
  );

  // Require mode as any stored copy shows it, including one this start cannot otherwise use.
  let requireSeen = false;
  const readStored = (name: string) =>
    Effect.map(read(name, MAX_DOCUMENT_BYTES), (bytes) => {
      requireSeen ||= readRequire(bytes);
      return readDocument(bytes);
    });
  yield* Effect.gen(function* () {
    const raw = yield* read(STATIC, 32);
    if (raw) {
      try {
        identity = new NoiseIdentity(primitives, raw);
      } catch {
        lock();
      } finally {
        raw.fill(0);
      }
    }
    const main = yield* readStored(CURRENT);
    if (identity && main && main !== "newer" && main.staticKeyId === keyId(identity)) {
      setState({ status: "normal", require: main.require, document: main });
      return;
    }
    const previous = yield* readStored(PREVIOUS);
    if (raw === undefined && main === undefined && previous === undefined) {
      yield* writeNewIdentity(false);
    } else if (
      identity &&
      main == null &&
      previous &&
      previous !== "newer" &&
      // An unmarked v2 backup can contain a device removed by the old rotating writer.
      previous.recoveryVersion === 1 &&
      previous.staticKeyId === keyId(identity)
    ) {
      const at = yield* nowIso;
      // The backup can lag the lost copy by one write. Where require mode was on, the logins
      // that copy allowed are unknown, so everything issued before now is refused again.
      // Where it was off there is nothing to refuse: the backup comes back as it is, and a
      // damaged file never turns require mode on by itself.
      const recovered: Document = requireSeen
        ? {
            ...previous,
            generation: previous.generation + 1,
            require: true,
            requireOnAt: previous.requireOnAt ?? at,
            notValidBefore: at,
            plainSessions: [],
            plainLinks: [],
          }
        : { ...previous, generation: previous.generation + 1 };
      const document = yield* persist(recovered);
      setState({
        status: "degraded",
        require: document.require,
        notice: document.require ? DEGRADED_NOTICE : RESTORED_NOTICE,
        document,
      });
    } else {
      lock(requireSeen);
    }
  }).pipe(
    Effect.catch(() =>
      // One copy failing to read leaves the other to say whether require mode was on.
      Effect.forEach([CURRENT, PREVIOUS], (name) => Effect.ignore(readStored(name)), {
        discard: true,
      }).pipe(Effect.andThen(Effect.sync(() => lock(requireSeen)))),
    ),
    Effect.uninterruptible,
  );

  const unlocked = Effect.sync(() => state).pipe(
    Effect.filterOrFail(
      (current) => current.status !== "locked",
      () => new DeviceStoreError({ reason: "locked" }),
    ),
  );
  const changed = (notice: Omit<DeviceChange, "t" | "at">, at: string) =>
    PubSub.publish<DeviceChange>(changes, { t: "devices-changed", ...notice, at });

  const prune = (doc: Document, now: number) => {
    const valid = (entry: PlainSession | PlainLink) =>
      entry.expiresAt === null ||
      DateTime.toEpochMillis(DateTime.makeUnsafe(entry.expiresAt)) > now;
    const plainSessions = doc.plainSessions.filter(valid);
    const plainLinks = doc.plainLinks.filter(valid);
    return plainSessions.length === doc.plainSessions.length &&
      plainLinks.length === doc.plainLinks.length
      ? doc
      : { ...doc, plainSessions, plainLinks };
  };
  /** Whether the saved settings are still the ones in memory, after a write that failed. */
  const savedIs = (doc: Document) =>
    read(CURRENT, MAX_DOCUMENT_BYTES).pipe(
      Effect.map((bytes) => {
        const saved = readDocument(bytes);
        if (saved == null || saved === "newer") return false;
        const expected = encodeDocument({ ...doc, recoveryVersion: 1 });
        const actual = encodeDocument({ ...saved, recoveryVersion: 1 });
        return Option.isSome(expected) && Option.isSome(actual) && actual.value === expected.value;
      }),
      Effect.orElseSucceed(() => false),
    );
  /**
   * `adds`: the write takes no access away. When it fails before it replaced anything (a full
   * disk), everyone else stays connected and only the new login or device is refused. Any other
   * write that fails locks: whoever it was to shut out must not stay in.
   */
  const commit = Effect.fnUntraced(function* (next: Document, adds = false) {
    const current = yield* unlocked;
    const now = yield* DateTime.now;
    const pruned = prune(
      { ...next, generation: current.document.generation + 1 },
      DateTime.toEpochMillis(now),
    );
    // A write that would have turned require mode on locks as if it had.
    const document = yield* persist(pruned).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          if (!adds || !(yield* savedIs(current.document))) lock(pruned.require);
        }),
      ),
    );
    setState({ ...current, require: document.require, document });
    return DateTime.formatIso(now);
  });

  const find = (doc: Document, key: Uint8Array) =>
    doc.devices.find((device) => primitives.equal(Buffer.from(device.publicKey, "base64url"), key));

  const writePolicy = (
    update: (current: Policy) => Partial<Policy>,
    adds: (current: Policy) => boolean = () => false,
  ) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const { document } = yield* unlocked;
        const next = {
          ...document,
          ...update(document),
          v: 2 as const,
          staticKeyId: document.staticKeyId,
          devices: document.devices,
        };
        if (!isPolicy(next)) return yield* new DeviceStoreError({ reason: "persist" });
        const at = yield* commit(next, adds(document));
        yield* Effect.forEach(policyNotices(document, next), (notice) => changed(notice, at), {
          discard: true,
        });
      }).pipe(Effect.uninterruptible),
    );

  const updatePolicy: E2eDeviceStore["Service"]["updatePolicy"] = (update) => writePolicy(update);

  return E2eDeviceStore.of({
    state: Effect.sync(() => state),
    requireState: Effect.sync(() =>
      state.status === "locked" ? "locked" : state.require ? "on" : "off",
    ),
    changes: Stream.fromPubSub(changes),
    awaitInvalidation: (id) =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(stateChanges);
          while (
            state.status !== "locked" &&
            state.document.devices.some((device) => device.id === id)
          ) {
            yield* PubSub.take(subscription);
          }
          return state.status === "locked" ? "server-error" : "device-removed";
        }),
      ),
    withIdentity: (use) =>
      Effect.suspend(() =>
        identity === undefined
          ? Effect.fail(new DeviceStoreError({ reason: "locked" }))
          : Effect.sync(() => use(identity!)),
      ),
    findDevice: (key) => Effect.map(unlocked, ({ document }) => find(document, key)),
    addDevice: (key, input, checks) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const { document } = yield* unlocked;
          const local = identity!;
          if (
            (checks.identity && checks.identity !== local) ||
            checks.allow?.(document) === false
          ) {
            return yield* new DeviceStoreError({ reason: "invalid-device" });
          }
          if (!isCanonicalPublicKey(key))
            return yield* new DeviceStoreError({ reason: "invalid-device" });
          if (
            primitives.equal(local.publicKey(), key) ||
            find(document, key) ||
            checks.hasLiveGrant(key)
          ) {
            return yield* new DeviceStoreError({ reason: "key-conflict" });
          }
          // Out-of-band key enrollment has no Noise DH to reject low-order points.
          try {
            local.dh(key).fill(0);
          } catch {
            return yield* new DeviceStoreError({ reason: "invalid-device" });
          }
          const at = yield* nowIso;
          const device = {
            ...input,
            id: newDeviceId((size) => primitives.randomBytes(size)),
            publicKey: Buffer.from(key).toString("base64url"),
            enrolledAt: at,
          };
          if (!isDevice(device) || (device.kind === "web") !== (device.codeOrigin !== undefined)) {
            return yield* new DeviceStoreError({ reason: "invalid-device" });
          }
          yield* commit({ ...document, devices: [...document.devices, device] }, true);
          yield* changed({ change: "added", label: device.label, deviceId: device.id }, at);
          return device;
        }).pipe(Effect.uninterruptible),
      ),
    removeDevice: (id) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const { document } = yield* unlocked;
          const device = document.devices.find((entry) => entry.id === id);
          if (!device) return false;
          const at = yield* commit({
            ...document,
            devices: document.devices.filter((entry) => entry.id !== id),
          });
          if (connectedDeviceIds.delete(id)) {
            yield* persistConnectedDevices(connectedDeviceIds);
          }
          yield* changed({ change: "removed", label: device.label, deviceId: id }, at);
          return true;
        }).pipe(Effect.uninterruptible),
      ),
    reset: mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* writeNewIdentity(true);
        yield* changed({ change: "reset", label: "" }, yield* nowIso);
      }).pipe(Effect.uninterruptible),
    ),
    updatePolicy,
    setPlainSession: (id, entry) =>
      writePolicy(
        ({ plainSessions }) => ({
          plainSessions: [
            ...plainSessions.filter((session) => session.id !== id),
            ...(entry ? [{ ...entry, id }] : []),
          ],
        }),
        ({ plainSessions }) =>
          entry !== null && !plainSessions.some((session) => session.id === id),
      ),
    setPlainLink: (id, entry) =>
      writePolicy(
        ({ plainLinks }) => ({
          plainLinks: [
            ...plainLinks.filter((link) => link.id !== id),
            ...(entry ? [{ ...entry, id }] : []),
          ],
        }),
        ({ plainLinks }) => entry !== null && !plainLinks.some((link) => link.id === id),
      ),
    prunePlaintext: mutex.withPermits(1)(
      Effect.gen(function* () {
        const { document } = yield* unlocked;
        const next = prune(document, DateTime.toEpochMillis(yield* DateTime.now));
        // Only entries past their own expiry go, and that is checked at every use.
        if (next !== document) yield* commit(next, true);
      }).pipe(Effect.uninterruptible),
    ),
    outsideAgentsEnabled: Effect.gen(function* () {
      yield* changed({ change: "outside-agents-on", label: "" }, yield* nowIso);
    }),
    noteDeviceEncryptedConnection: (deviceId) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          if (state.status === "locked") return;
          if (!state.document.devices.some((device) => device.id === deviceId)) return;
          if (connectedDeviceIds.has(deviceId)) return;
          connectedDeviceIds.add(deviceId);
          yield* persistConnectedDevices(connectedDeviceIds);
        }),
      ),
    hasVerifiedEncryptedDevice: Effect.sync(() => {
      if (state.status === "locked") return false;
      return state.document.devices.some(
        (device) =>
          device.enrolledVia === "qr" ||
          device.enrolledVia === "typed" ||
          connectedDeviceIds.has(device.id),
      );
    }),
  });
});

export const layer = Layer.effect(E2eDeviceStore, make);
