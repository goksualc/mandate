import type { Order } from "./types.js";

/**
 * A mandate-violating order cannot be proven: `nargo execute` fails on the
 * violated circuit assertion. This is the protocol's primary enforcement
 * (ex ante, not punitive) — the failure surfaces here, before anything
 * touches the chain.
 */
export class MandateViolationError extends Error {
  constructor(
    public readonly reason: string,
    public readonly order: Order,
  ) {
    super(`order violates the mandate and cannot be proven: ${reason}`);
    this.name = "MandateViolationError";
  }
}

/**
 * The sequencer's reported portfolio state root disagrees with the
 * on-chain anchored root. The chain's root is the sole source of truth;
 * proving against anything else would let a compromised or lagging
 * sequencer fabricate a healthier portfolio.
 */
export class PortfolioMismatchError extends Error {
  constructor(
    public readonly sequencerRoot: bigint,
    public readonly onchainRoot: bigint,
  ) {
    super(
      `sequencer portfolio root ${sequencerRoot} does not match the on-chain root ${onchainRoot} — refusing to prove against untrusted state`,
    );
    this.name = "PortfolioMismatchError";
  }
}

/**
 * The locally-held plaintext policy does not open the policy commitment
 * registered on-chain for this agent. Proving would either fail on-chain
 * (public input mismatch) or, worse, silently prove against a stale
 * mandate — so this is checked before any proof is generated.
 */
export class PolicyMismatchError extends Error {
  constructor(
    public readonly localCommitment: bigint,
    public readonly registeredCommitment: bigint,
  ) {
    super(
      `local policy commitment ${localCommitment} does not match the on-chain registered commitment ${registeredCommitment} — refusing to prove with a stale or wrong mandate`,
    );
    this.name = "PolicyMismatchError";
  }
}

/**
 * The proof binds a specific epoch; if the commit window closed (or the
 * epoch advanced) while the proof was being generated, submitting would
 * be a guaranteed on-chain revert. Thrown instead of burning a transaction.
 */
export class EpochClosedError extends Error {
  constructor(public readonly epoch: bigint) {
    super(`epoch ${epoch}'s commit window closed while proving; the order was not submitted`);
    this.name = "EpochClosedError";
  }
}
