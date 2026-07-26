// Re-exported from the standalone SDK package (packages/mandate-sdk) — the
// canonical source of the prover wrapper. Kept as a local module so
// existing relative imports across agents/src resolve unchanged.
export {
  PolicyProver,
  MandateViolationError,
  type ProveRequest,
  type ProveResult,
} from "@0xgks/mandate-sdk";
