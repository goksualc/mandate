import type { Order, PolicyParams } from "./types.js";
export interface ProveRequest {
    epoch: bigint;
    breaker: boolean;
    policy: PolicyParams;
    order: Order;
    orderSalt: bigint;
    whitelistIndex: number;
    whitelistPath: bigint[];
    positionEnc: bigint;
    dailyPnlEnc: bigint;
    stateIndex: number;
    statePath: bigint[];
    stateRoot: bigint;
}
export interface ProveResult {
    proof: `0x${string}`;
    publicInputs: `0x${string}`[];
    orderCommitment: bigint;
}
export declare class PolicyProver {
    private readonly circuitDir;
    private readonly nargoBin;
    private readonly bbBin;
    constructor(circuitDir: string, nargoBin?: string, bbBin?: string);
    private get acirPath();
    private get vkPath();
    /** compile the circuit and write the verification key once, upfront */
    prepare(): Promise<void>;
    prove(req: ProveRequest): Promise<ProveResult>;
    private renderProverToml;
}
//# sourceMappingURL=prover.d.ts.map