import { bytesToHex } from "@noble/hashes/utils";

import { checkX25519Secret, KEY_BYTES, noblePrimitives, type X25519KeyPair } from "./primitives.ts";

export interface EnrolledDevice {
  readonly id: string;
  readonly publicKey: Uint8Array;
  readonly label: string;
  readonly kind: "ios" | "android" | "desktop" | "web";
  readonly codeOrigin?: string;
  readonly enrolledAt: string;
  // Pending enrollments are deliberately not stored.
  readonly verification: "verified";
}

export interface MacDeviceList {
  readonly v: 1;
  readonly require: boolean;
  readonly switchedAt?: string;
  readonly staticKeyId: string;
  readonly devices: ReadonlyArray<EnrolledDevice>;
}

export interface MacKeyStore {
  readonly readStaticKey: () => Promise<X25519KeyPair | undefined>;
  /** Atomically installs a candidate only if no static key exists; returns the stored key. */
  readonly initializeStaticKey: (key: X25519KeyPair) => Promise<X25519KeyPair>;
  readonly readDevices: () => Promise<MacDeviceList | undefined>;
  /** Writes only the device document. The caller serializes read-modify-write. */
  readonly writeDevices: (devices: MacDeviceList) => Promise<void>;
}

export interface MacPin {
  readonly v: 1;
  readonly publicKey: Uint8Array;
  readonly enrolledAt: string;
  readonly deviceId: string;
}

export interface ClientKeyStore {
  readonly readDeviceKey: () => Promise<X25519KeyPair | undefined>;
  /** Atomically installs the candidate only if no key exists; returns the stored key. */
  readonly initializeDeviceKey: (key: X25519KeyPair) => Promise<X25519KeyPair>;
  readonly readPin: (environmentId: string) => Promise<MacPin | undefined>;
  /** Only after authenticated enrollment. Replacement must be explicitly authorized. */
  readonly savePin: (
    environmentId: string,
    pin: MacPin,
    options?: { readonly replaceExisting: boolean },
  ) => Promise<void>;
  readonly removePin: (environmentId: string) => Promise<void>;
}

function copyPair(key: X25519KeyPair): X25519KeyPair {
  return { privateKey: Uint8Array.from(key.privateKey), publicKey: Uint8Array.from(key.publicKey) };
}

function copyDevices(state: MacDeviceList): MacDeviceList {
  return {
    ...state,
    devices: state.devices.map((device) => ({
      ...device,
      publicKey: Uint8Array.from(device.publicKey),
    })),
  };
}

export function macStaticKeyId(publicKey: Uint8Array): string {
  if (publicKey.length !== KEY_BYTES) throw new Error("Invalid Mac public key");
  return bytesToHex(noblePrimitives.hash(publicKey).subarray(0, 8));
}

function checkedPair(key: X25519KeyPair): X25519KeyPair {
  checkX25519Secret(noblePrimitives.equal, key.privateKey);
  if (
    key.publicKey.length !== KEY_BYTES ||
    !noblePrimitives.equal(noblePrimitives.publicKey(key.privateKey), key.publicKey)
  ) {
    throw new Error("Invalid X25519 key pair");
  }
  return copyPair(key);
}

export function memoryMacKeyStore(): MacKeyStore {
  let key: X25519KeyPair | undefined;
  let staticKeyId: string | undefined;
  let devices: MacDeviceList | undefined;
  return {
    readStaticKey: async () => key && copyPair(key),
    initializeStaticKey: async (candidate) => {
      if (!key) {
        key = checkedPair(candidate);
        staticKeyId = macStaticKeyId(key.publicKey);
      }
      return copyPair(key);
    },
    readDevices: async () => devices && copyDevices(devices),
    writeDevices: async (next) => {
      if (
        !staticKeyId ||
        next.staticKeyId !== staticKeyId ||
        next.v !== 1 ||
        next.devices.some(
          (device) => device.publicKey.length !== KEY_BYTES || device.verification !== "verified",
        )
      ) {
        throw new Error("Invalid Mac device list");
      }
      devices = copyDevices(next);
    },
  };
}

function copyPin(pin: MacPin): MacPin {
  return { ...pin, publicKey: Uint8Array.from(pin.publicKey) };
}

export function memoryClientKeyStore(): ClientKeyStore {
  let deviceKey: X25519KeyPair | undefined;
  const pins = new Map<string, MacPin>();
  return {
    readDeviceKey: async () => deviceKey && copyPair(deviceKey),
    initializeDeviceKey: async (key) => copyPair((deviceKey ??= checkedPair(key))),
    readPin: async (id) => {
      const pin = pins.get(id);
      return pin && copyPin(pin);
    },
    savePin: async (id, pin, options) => {
      if (id.length === 0 || pin.v !== 1 || pin.publicKey.length !== KEY_BYTES)
        throw new Error("Invalid Mac pin");
      if (pins.has(id) && options?.replaceExisting !== true)
        throw new Error("Mac pin already exists");
      pins.set(id, copyPin(pin));
    },
    removePin: async (id) => {
      pins.delete(id);
    },
  };
}
