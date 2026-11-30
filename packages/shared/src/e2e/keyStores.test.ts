import { expect, it } from "vite-plus/test";

import { fakeNoisePrimitives } from "./fixtures.ts";
import {
  macStaticKeyId,
  memoryClientKeyStore,
  memoryMacKeyStore,
  type MacDeviceList,
} from "./keyStores.ts";
import { generateKeyPair } from "./primitives.ts";

it("isolates stored Mac identity and verified devices from changes to caller buffers", async () => {
  const store = memoryMacKeyStore();
  expect(await store.readStaticKey()).toBeUndefined();
  expect(await store.readDevices()).toBeUndefined();
  const rng = fakeNoisePrimitives(7);
  const staticKey = generateKeyPair(rng);
  const id = macStaticKeyId(staticKey.publicKey);
  const state: MacDeviceList = {
    v: 1,
    require: true,
    switchedAt: "2026-12-01T15:00:00Z",
    staticKeyId: id,
    devices: [
      {
        id: "test-device",
        publicKey: generateKeyPair(rng).publicKey,
        label: "test",
        kind: "ios",
        verification: "verified",
        enrolledAt: "2026-12-01T15:00:00Z",
      },
    ],
  };
  const originalKey = structuredClone(staticKey);
  const original = structuredClone(state);
  await expect(store.writeDevices(state)).rejects.toThrow();
  const competing = generateKeyPair(rng);
  expect(
    await Promise.all([store.initializeStaticKey(staticKey), store.initializeStaticKey(competing)]),
  ).toEqual([originalKey, originalKey]);
  await expect(
    store.writeDevices({ ...state, staticKeyId: macStaticKeyId(competing.publicKey) }),
  ).rejects.toThrow();
  await store.writeDevices(state);
  staticKey.privateKey.fill(0);
  state.devices[0]!.publicKey.fill(0);
  const key = await store.readStaticKey();
  expect(key).toEqual(originalKey);
  key!.privateKey.fill(0);
  expect(await store.readDevices()).toEqual(original);
  await store.writeDevices({ ...original, devices: [] });
  expect((await store.readDevices())?.devices).toEqual([]);
  expect(await store.readStaticKey()).toEqual(originalKey);
});

it("initializes one device identity and stores independent replaceable/removable environment pins", async () => {
  const store = memoryClientKeyStore();
  const rng = fakeNoisePrimitives(11);
  const first = generateKeyPair(rng);
  const second = generateKeyPair(rng);
  expect(await store.readDeviceKey()).toBeUndefined();
  const keys = await Promise.all([
    store.initializeDeviceKey(first),
    store.initializeDeviceKey(second),
  ]);
  expect(keys).toEqual([first, first]);
  keys[0].privateKey.fill(0);
  expect(await store.readDeviceKey()).toEqual(first);
  expect(await store.readPin("one")).toBeUndefined();
  const pin = {
    v: 1,
    publicKey: first.publicKey.slice(),
    enrolledAt: "2026-12-01T15:00:00Z",
    deviceId: "test",
  } as const;
  await store.savePin("one", pin);
  await store.savePin("two", pin);
  pin.publicKey.fill(0);
  expect((await store.readPin("one"))?.publicKey).toEqual(first.publicKey);
  await expect(store.savePin("one", { ...pin, publicKey: second.publicKey })).rejects.toThrow(
    "Mac pin already exists",
  );
  expect((await store.readPin("one"))?.publicKey).toEqual(first.publicKey);
  await store.savePin("one", { ...pin, publicKey: second.publicKey }, { replaceExisting: true });
  expect((await store.readPin("one"))?.publicKey).toEqual(second.publicKey);
  await store.removePin("one");
  expect(await store.readPin("one")).toBeUndefined();
  expect((await store.readPin("two"))?.publicKey).toEqual(first.publicKey);
  expect(await store.readDeviceKey()).toEqual(first);
});
