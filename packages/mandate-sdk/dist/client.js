// MandateClient: the SDK's single public entry point.
//
//   order (from the agent's strategy)
//     -> normalize
//     -> read current epoch + anchored on-chain state
//     -> fetch the anchored portfolio witness from the sequencer
//     -> prepare policy + portfolio witness data
//     -> generate the order commitment + Noir witness input
//     -> nargo execute -> bb prove -> read proof + public inputs
//     -> submit the proof-gated commitment on-chain
//     -> hand the plaintext envelope to the sequencer for reveal
//
// This mirrors the per-epoch flow of @mandate/agents' AgentRunner, minus
// the strategy decision step: the caller has already decided the order,
// this client is the mechanical "prove it and get it committed" primitive.
import { createPublicClient, createWalletClient, http, parseAbi, } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { toHex32 } from "./constants.js";
import { policyCommitment } from "./commitments.js";
import { PolicyProver } from "./prover.js";
import { EpochClosedError, PolicyMismatchError, PortfolioMismatchError } from "./errors.js";
const auctionAbi = parseAbi([
    "function submitOrder(bytes32 agentId, bytes32 orderCommitment, bytes proof)",
    "function currentEpoch() view returns (uint64)",
    "function phase() view returns (uint8)",
    "function breaker() view returns (bool)",
    "function stateRootOf(bytes32) view returns (bytes32)",
]);
const registryAbi = parseAbi([
    "function policyCommitmentOf(bytes32) view returns (bytes32)",
]);
export class MandateClient {
    cfg;
    publicClient;
    wallet;
    prover;
    fetchImpl;
    orderSaltBase;
    saltCounter = 0n;
    constructor(cfg) {
        this.cfg = cfg;
        const chain = cfg.chain ?? foundry;
        this.publicClient =
            cfg.publicClient ?? createPublicClient({ chain, transport: http(cfg.rpcUrl), pollingInterval: 200 });
        this.wallet =
            cfg.walletClient ??
                createWalletClient({
                    account: privateKeyToAccount(cfg.sessionPrivateKey),
                    chain,
                    transport: http(cfg.rpcUrl),
                    pollingInterval: 200,
                });
        this.prover = new PolicyProver(cfg.circuitDir, cfg.nargoBin, cfg.bbBin);
        this.fetchImpl = cfg.fetch ?? fetch;
        this.orderSaltBase = cfg.orderSaltBase ?? BigInt(Date.now()) * 1000000n;
    }
    /**
     * Prove an order compliant with the agent's mandate and submit it.
     *
     * Throws `MandateViolationError` (never touching the chain) if the order
     * violates the mandate; `PolicyMismatchError` if the local plaintext
     * policy doesn't open the on-chain registered commitment; or
     * `PortfolioMismatchError` if the sequencer's reported state root
     * disagrees with the on-chain anchored root.
     */
    async proveAndSubmit(order) {
        const internalOrder = normalizeOrder(order);
        // 1. read anchored state: current epoch/phase/breaker + on-chain root
        const [epoch, phase, breaker, onchainRoot] = await Promise.all([
            this.publicClient.readContract({
                address: this.cfg.auctionAddress,
                abi: auctionAbi,
                functionName: "currentEpoch",
            }),
            this.publicClient.readContract({ address: this.cfg.auctionAddress, abi: auctionAbi, functionName: "phase" }),
            this.publicClient.readContract({ address: this.cfg.auctionAddress, abi: auctionAbi, functionName: "breaker" }),
            this.publicClient.readContract({
                address: this.cfg.auctionAddress,
                abi: auctionAbi,
                functionName: "stateRootOf",
                args: [this.cfg.agentId],
            }),
        ]);
        const epochBig = BigInt(epoch);
        if (phase !== 0)
            throw new EpochClosedError(epochBig); // not a commit window; fail fast
        // 2. defensive check: the local mandate plaintext must open the
        // REGISTERED commitment — refuse to prove with a stale/wrong policy
        const registeredCommitment = await this.publicClient.readContract({
            address: this.cfg.registryAddress,
            abi: registryAbi,
            functionName: "policyCommitmentOf",
            args: [this.cfg.agentId],
        });
        const localCommitment = policyCommitment(this.cfg.policy);
        if (BigInt(registeredCommitment) !== localCommitment) {
            throw new PolicyMismatchError(localCommitment, BigInt(registeredCommitment));
        }
        // 3. fetch the anchored portfolio witness from the sequencer; refuse
        // to prove against anything but the on-chain root of record
        const pf = await this.getJson(`${this.cfg.sequencerUrl}/portfolio/${this.cfg.agentId}`);
        if (BigInt(pf.stateRoot) !== BigInt(onchainRoot)) {
            throw new PortfolioMismatchError(BigInt(pf.stateRoot), BigInt(onchainRoot));
        }
        // 4. prove compliance — a violating order dies here, off-chain, and
        // throws MandateViolationError; nothing below ever runs for it
        const orderSalt = this.orderSaltBase + this.saltCounter++;
        const res = await this.prover.prove({
            epoch: epochBig,
            breaker,
            policy: this.cfg.policy,
            order: internalOrder,
            orderSalt,
            whitelistIndex: pf.whitelistIndex,
            whitelistPath: pf.whitelistPath.map(BigInt),
            positionEnc: BigInt(pf.positionEnc),
            dailyPnlEnc: BigInt(pf.dailyPnlEnc),
            stateIndex: pf.stateIndex,
            statePath: pf.statePath.map(BigInt),
            stateRoot: BigInt(pf.stateRoot),
        });
        // 5. the proof binds this epoch; refuse to burn a tx on a guaranteed
        // revert if the commit window already closed while proving
        const [nowEpoch, nowPhase] = await Promise.all([
            this.publicClient.readContract({
                address: this.cfg.auctionAddress,
                abi: auctionAbi,
                functionName: "currentEpoch",
            }),
            this.publicClient.readContract({ address: this.cfg.auctionAddress, abi: auctionAbi, functionName: "phase" }),
        ]);
        if (BigInt(nowEpoch) !== epochBig || nowPhase !== 0) {
            throw new EpochClosedError(epochBig);
        }
        // 6. submit the proof-gated commitment on-chain
        const ocHex = toHex32(res.orderCommitment);
        const txHash = await this.wallet.writeContract({
            address: this.cfg.auctionAddress,
            abi: auctionAbi,
            functionName: "submitOrder",
            args: [this.cfg.agentId, ocHex, res.proof],
        });
        const receipt = await this.publicClient.waitForTransactionReceipt({ hash: txHash });
        if (receipt.status !== "success") {
            throw new Error(`submitOrder tx ${txHash} reverted on-chain`);
        }
        // 7. hand the plaintext envelope to the sequencer for the reveal phase
        await this.postJson(`${this.cfg.sequencerUrl}/envelope`, {
            agentId: this.cfg.agentId,
            orderCommitment: ocHex,
            epoch: epochBig.toString(),
            market: internalOrder.market.toString(),
            side: internalOrder.side,
            size: internalOrder.size,
            limitPrice: internalOrder.limitPrice,
            orderSalt: orderSalt.toString(),
        });
        return {
            epoch: epochBig,
            orderCommitment: ocHex,
            proof: res.proof,
            publicInputs: res.publicInputs,
            txHash,
        };
    }
    async getJson(url) {
        const res = await this.fetchImpl(url);
        if (!res.ok)
            throw new Error(`GET ${url} -> ${res.status}`);
        return (await res.json());
    }
    async postJson(url, body) {
        const res = await this.fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok)
            throw new Error(`POST ${url} -> ${res.status}: ${await res.text()}`);
    }
}
function normalizeOrder(o) {
    const market = BigInt(o.market);
    const side = o.side === "buy" ? 0 : 1;
    const size = Number(o.amount);
    const limitPrice = Number(o.limitPrice);
    if (!Number.isInteger(size) || size <= 0) {
        throw new Error(`order.amount must be a positive integer, got "${o.amount}"`);
    }
    if (!Number.isInteger(limitPrice) || limitPrice <= 0) {
        throw new Error(`order.limitPrice must be a positive integer, got "${o.limitPrice}"`);
    }
    return { market, side, size, limitPrice };
}
