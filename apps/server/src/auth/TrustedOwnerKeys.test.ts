// @effect-diagnostics nodeBuiltinImport:off - Exercises the synchronous owner-key file on a real temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as OwnerKeys from "./TrustedOwnerKeys.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  OwnerKeys.resetTrustedOwnerKeysForTest();
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const pairedPhone = (key: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-keys-"));
  dirs.push(dir);
  const file = OwnerKeys.trustedOwnerKeysFile(dir);
  OwnerKeys.loadTrustedOwnerKeys(file);
  const { code } = OwnerKeys.startOwnerPhonePairing();
  expect(OwnerKeys.claimOwnerPhonePairing(key, OwnerKeys.ownerPhonePairingProof(code, key))).toBe(
    "trusted",
  );
  return file;
};

it("clearOwnerKeys still clears every phone when the empty list can't be written", () => {
  const key = "owner-phone-key-4444444444444444444444";
  const file = pairedPhone(key);
  // A directory where the temporary file goes makes the write fail, like a full disk would.
  NodeFS.mkdirSync(`${file}.${process.pid}.tmp`);

  expect(OwnerKeys.clearOwnerKeys()).toBe(true);
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
  expect(OwnerKeys.listOwnerKeys()).toEqual([]);
  expect(NodeFS.existsSync(file)).toBe(false);

  OwnerKeys.loadTrustedOwnerKeys(file);
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
});

it("clearOwnerKeys reports failure and keeps the phone when the file can't be changed at all", () => {
  const key = "owner-phone-key-5555555555555555555555";
  const file = pairedPhone(key);
  const dir = NodePath.dirname(file);
  NodeFS.chmodSync(dir, 0o500);
  try {
    expect(OwnerKeys.clearOwnerKeys()).toBe(false);
    expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(true);
  } finally {
    NodeFS.chmodSync(dir, 0o700);
  }
});

it("removeOwnerKey still removes the phone when the list without it can't be written", () => {
  const key = "owner-phone-key-6666666666666666666666";
  const file = pairedPhone(key);
  // A directory where the temporary file goes makes the write fail, like a full disk would.
  NodeFS.mkdirSync(`${file}.${process.pid}.tmp`);

  expect(OwnerKeys.removeOwnerKey(key)).toBe(true);
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);

  OwnerKeys.loadTrustedOwnerKeys(file);
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
});

it("removeOwnerKey on a full disk with two phones keeps the remaining phone in memory until a file returns", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "owner-keys-two-"));
  dirs.push(dir);
  const file = OwnerKeys.trustedOwnerKeysFile(dir);
  const phoneA = "owner-phone-key-aaaaaaaaaaaaaaaaaaaaaa";
  const phoneB = "owner-phone-key-bbbbbbbbbbbbbbbbbbbbbb";
  const phoneC = "owner-phone-key-cccccccccccccccccccccc";
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      keys: [
        { thumbprint: phoneA, trustedAt: "2026-12-24T00:00:00.000Z", sessions: [] },
        { thumbprint: phoneB, trustedAt: "2026-12-24T00:00:00.000Z", sessions: [] },
      ],
    }),
  );
  OwnerKeys.loadTrustedOwnerKeys(file);

  // Block temp file writes like a full disk would.
  NodeFS.mkdirSync(`${file}.${process.pid}.tmp`);
  expect(OwnerKeys.removeOwnerKey(phoneA)).toBe(true);
  expect(NodeFS.existsSync(file)).toBe(false);
  expect(OwnerKeys.isTrustedOwnerKey(phoneA)).toBe(false);
  expect(OwnerKeys.isTrustedOwnerKey(phoneB)).toBe(true);
  // listOwnerKeys() forces a refresh: the unsaved list in memory wins while the file is missing.
  expect(OwnerKeys.listOwnerKeys().map(({ thumbprint }) => thumbprint)).toEqual([phoneB]);
  expect(OwnerKeys.isTrustedOwnerKey(phoneB)).toBe(true);

  // Once a file shows up again on disk, it takes over.
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      keys: [{ thumbprint: phoneC, trustedAt: "2026-12-24T00:00:00.000Z", sessions: [] }],
    }),
  );
  expect(OwnerKeys.listOwnerKeys().map(({ thumbprint }) => thumbprint)).toEqual([phoneC]);
  expect(OwnerKeys.isTrustedOwnerKey(phoneB)).toBe(false);
  expect(OwnerKeys.isTrustedOwnerKey(phoneC)).toBe(true);
});

it("a new phone replaces the old one only once it is saved", () => {
  const old = "owner-phone-key-1111111111111111111111";
  const next = "owner-phone-key-2222222222222222222222";
  const file = pairedPhone(old);
  const claim = () => {
    const { code } = OwnerKeys.startOwnerPhonePairing();
    return OwnerKeys.claimOwnerPhonePairing(next, OwnerKeys.ownerPhonePairingProof(code, next));
  };
  const trusted = () => OwnerKeys.listOwnerKeys().map(({ thumbprint }) => thumbprint);

  NodeFS.mkdirSync(`${file}.${process.pid}.tmp`);
  expect(claim()).toBe("save-failed");
  expect(OwnerKeys.setOwnerPhoneFromMac(next)).toBe("failed");
  expect(trusted()).toEqual([old]);
  NodeFS.rmdirSync(`${file}.${process.pid}.tmp`);

  expect(claim()).toBe("trusted");
  expect(trusted()).toEqual([next]);
  expect(OwnerKeys.ownerPhoneForSync()).toBe(next);
});

it("reports only what a file said, and remembers a removal across a restart", () => {
  const key = "owner-phone-key-3333333333333333333333";
  const file = pairedPhone(key);
  const restart = () => {
    OwnerKeys.resetTrustedOwnerKeysForTest();
    OwnerKeys.loadTrustedOwnerKeys(file);
  };
  expect(OwnerKeys.ownerPhoneForSync()).toBe(key);

  // Damaged: the phone isn't trusted here, sync isn't told to forget it, and a removal
  // that can't look at the list doesn't claim to have worked.
  const saved = NodeFS.readFileSync(file);
  NodeFS.writeFileSync(file, saved.subarray(0, 20));
  restart();
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
  expect(OwnerKeys.ownerPhoneForSync()).toBeUndefined();
  expect(OwnerKeys.removeOwnerKey(key)).toBe(false);
  NodeFS.writeFileSync(file, saved);
  restart();
  expect(OwnerKeys.ownerPhoneForSync()).toBe(key);

  expect(OwnerKeys.removeOwnerKey(key)).toBe(true);
  expect(OwnerKeys.ownerPhoneForSync()).toBeNull();
  restart();
  expect(OwnerKeys.ownerPhoneForSync()).toBeNull();

  // Never had one: nothing to say. Deleted while running: the owner removed it.
  NodeFS.rmSync(file);
  restart();
  expect(OwnerKeys.ownerPhoneForSync()).toBeUndefined();
  const { code } = OwnerKeys.startOwnerPhonePairing();
  OwnerKeys.claimOwnerPhonePairing(key, OwnerKeys.ownerPhonePairingProof(code, key));
  NodeFS.rmSync(file);
  expect(OwnerKeys.listOwnerKeys()).toEqual([]);
  expect(OwnerKeys.ownerPhoneForSync()).toBeNull();
});

it("trusts the phone again once its file can be read again", () => {
  const key = "owner-phone-key-7777777777777777777777";
  const file = pairedPhone(key);
  const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  let now = Date.UTC(2100, 0);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const later = () => {
    now += 5_000;
    return OwnerKeys.isTrustedOwnerKey(key);
  };

  // Unreadable for a moment, as with too many open files: the file itself never changes.
  NodeFS.chmodSync(file, 0);
  expect(OwnerKeys.listOwnerKeys()).toEqual([]);
  expect(later()).toBe(false);
  expect(later()).toBe(false);
  expect(warned).toHaveBeenCalledTimes(1);

  NodeFS.chmodSync(file, 0o600);
  expect(later()).toBe(true);
  expect(OwnerKeys.ownerPhoneForSync()).toBe(key);
});

it("notices a phone removed from the file after the clock was set back", () => {
  const key = "owner-phone-key-8888888888888888888888";
  const file = pairedPhone(key);
  let now = Date.UTC(2100, 0);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  expect(OwnerKeys.listOwnerKeys()).toHaveLength(1);

  now -= 60 * 60_000;
  NodeFS.rmSync(file);
  now += 5_000;
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
});

it("tells listeners when a phone key file is deleted after being temporarily unreadable", () => {
  const key = "owner-phone-key-9999999999999999999999";
  const file = pairedPhone(key);
  vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  let now = Date.UTC(2100, 0);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const changed = vi.fn();
  OwnerKeys.onOwnerPhoneChange(changed);

  NodeFS.chmodSync(file, 0);
  expect(OwnerKeys.listOwnerKeys()).toEqual([]);
  expect(OwnerKeys.ownerPhoneForSync()).toBeUndefined();
  changed.mockClear();

  // File deleted while unreadable: a listener still trusts the phone until it is told.
  NodeFS.rmSync(file);
  now += 5_000;
  expect(OwnerKeys.isTrustedOwnerKey(key)).toBe(false);
  expect(OwnerKeys.ownerPhoneForSync()).toBeNull();
  expect(changed).toHaveBeenCalledTimes(1);
});

it("tells listeners when every phone is removed while the key file can't be read", () => {
  const key = "owner-phone-key-9999999999999999999999";
  const file = pairedPhone(key);
  vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const changed = vi.fn();
  OwnerKeys.onOwnerPhoneChange(changed);

  NodeFS.chmodSync(file, 0);
  expect(OwnerKeys.listOwnerKeys()).toEqual([]);
  changed.mockClear();
  expect(OwnerKeys.clearOwnerKeys()).toBe(true);
  expect(OwnerKeys.ownerPhoneForSync()).toBeNull();
  expect(changed).toHaveBeenCalledTimes(1);
});
