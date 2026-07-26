// Re-exported from the standalone SDK package (packages/mandate-sdk) — the
// canonical source of these Noir-parity constants and helpers. Kept as a
// local module so existing relative imports across agents/src resolve
// unchanged.
export {
  WHITELIST_DEPTH,
  STATE_DEPTH,
  OFFSET,
  BN254_MODULUS,
  toField,
  toHex32,
  encodeSigned,
  decodeSigned,
} from "@0xgks/mandate-sdk";
