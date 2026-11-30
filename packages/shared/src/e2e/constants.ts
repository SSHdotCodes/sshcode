export const EMPTY = new Uint8Array(0);
export const MAX_NOISE_MESSAGE_BYTES = 65_535;
export const REKEY_NONCE = (1n << 64n) - 1n;

export function aesGcmNonce(counter: number | bigint): Uint8Array {
  if (
    typeof counter === "bigint"
      ? counter < 0n || counter > REKEY_NONCE
      : !Number.isSafeInteger(counter) || counter < 0
  )
    throw new Error("Invalid Noise nonce");
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(
    4,
    typeof counter === "bigint" ? Number(counter >> 32n) : Math.floor(counter / 2 ** 32),
  );
  view.setUint32(8, typeof counter === "bigint" ? Number(counter & 0xffff_ffffn) : counter);
  return nonce;
}
