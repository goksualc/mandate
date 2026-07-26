import type { Order } from "./types.js";
/**
 * A mandate-violating order cannot be proven: `nargo execute` fails on the
 * violated circuit assertion. This is the protocol's primary enforcement
 * (ex ante, not punitive) — the failure surfaces here, before anything
 * touches the chain.
 */
export declare class MandateViolationError extends Error {
    readonly reason: string;
    readonly order: Order;
    constructor(reason: string, order: Order);
}
/**
 * The sequencer's reported portfolio state root disagrees with the
 * on-chain anchored root. The chain's root is the sole source of truth;
 * proving against anything else would let a compromised or lagging
 * sequencer fabricate a healthier portfolio.
 */
export declare class PortfolioMismatchError extends Error {
    readonly sequencerRoot: bigint;
    readonly onchainRoot: bigint;
    constructor(sequencerRoot: bigint, onchainRoot: bigint);
}
/**
 * The locally-held plaintext policy does not open the policy commitment
 * registered on-chain for this agent. Proving would either fail on-chain
 * (public input mismatch) or, worse, silently prove against a stale
 * mandate — so this is checked before any proof is generated.
 */
export declare class PolicyMismatchError extends Error {
    readonly localCommitment: bigint;
    readonly registeredCommitment: bigint;
    constructor(localCommitment: bigint, registeredCommitment: bigint);
}
/**
 * The proof binds a specific epoch; if the commit window closed (or the
 * epoch advanced) while the proof was being generated, submitting would
 * be a guaranteed on-chain revert. Thrown instead of burning a transaction.
 */
export declare class EpochClosedError extends Error {
    readonly epoch: bigint;
    constructor(epoch: bigint);
}
//# sourceMappingURL=errors.d.ts.map