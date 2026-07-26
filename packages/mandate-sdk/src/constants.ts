// Must mirror circuits/policy_check/src/main.nr exactly.
export const WHITELIST_DEPTH = 4;
export const STATE_DEPTH = 8;
export const OFFSET = 1n << 32n; // offset encoding for signed values

export const BN254_MODULUS =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

export function toField(x: bigint): bigint {
  const m = x % BN254_MODULUS;
  return m < 0n ? m + BN254_MODULUS : m;
}

export function toHex32(x: bigint): `0x${string}` {
  return `0x${toField(x).toString(16).padStart(64, "0")}`;
}

/** offset-encode a signed integer as a u64 field value */
export function encodeSigned(x: bigint): bigint {
  const enc = x + OFFSET;
  if (enc < 0n || enc >= 1n << 64n) throw new Error(`signed value out of encodable range: ${x}`);
  return enc;
}

/** decode an offset-encoded u64 back to a signed integer */
export function decodeSigned(enc: bigint): bigint {
  return enc - OFFSET;
}
