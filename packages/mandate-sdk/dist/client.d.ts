import type { MandateClientConfig, MandateOrder, ProveAndSubmitResult } from "./types.js";
export declare class MandateClient {
    private readonly cfg;
    private readonly publicClient;
    private readonly wallet;
    private readonly prover;
    private readonly fetchImpl;
    private readonly orderSaltBase;
    private saltCounter;
    constructor(cfg: MandateClientConfig);
    /**
     * Prove an order compliant with the agent's mandate and submit it.
     *
     * Throws `MandateViolationError` (never touching the chain) if the order
     * violates the mandate; `PolicyMismatchError` if the local plaintext
     * policy doesn't open the on-chain registered commitment; or
     * `PortfolioMismatchError` if the sequencer's reported state root
     * disagrees with the on-chain anchored root.
     */
    proveAndSubmit(order: MandateOrder): Promise<ProveAndSubmitResult>;
    private getJson;
    private postJson;
}
//# sourceMappingURL=client.d.ts.map