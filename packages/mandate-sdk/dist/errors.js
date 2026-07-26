/**
 * A mandate-violating order cannot be proven: `nargo execute` fails on the
 * violated circuit assertion. This is the protocol's primary enforcement
 * (ex ante, not punitive) — the failure surfaces here, before anything
 * touches the chain.
 */
export class MandateViolationError extends Error {
    reason;
    order;
    constructor(reason, order) {
        super(`order violates the mandate and cannot be proven: ${reason}`);
        this.reason = reason;
        this.order = order;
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
    sequencerRoot;
    onchainRoot;
    constructor(sequencerRoot, onchainRoot) {
        super(`sequencer portfolio root ${sequencerRoot} does not match the on-chain root ${onchainRoot} — refusing to prove against untrusted state`);
        this.sequencerRoot = sequencerRoot;
        this.onchainRoot = onchainRoot;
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
    localCommitment;
    registeredCommitment;
    constructor(localCommitment, registeredCommitment) {
        super(`local policy commitment ${localCommitment} does not match the on-chain registered commitment ${registeredCommitment} — refusing to prove with a stale or wrong mandate`);
        this.localCommitment = localCommitment;
        this.registeredCommitment = registeredCommitment;
        this.name = "PolicyMismatchError";
    }
}
/**
 * The proof binds a specific epoch; if the commit window closed (or the
 * epoch advanced) while the proof was being generated, submitting would
 * be a guaranteed on-chain revert. Thrown instead of burning a transaction.
 */
export class EpochClosedError extends Error {
    epoch;
    constructor(epoch) {
        super(`epoch ${epoch}'s commit window closed while proving; the order was not submitted`);
        this.epoch = epoch;
        this.name = "EpochClosedError";
    }
}
