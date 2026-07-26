// Agent runner: at the start of every epoch —
//   read state → decide → prove → commit → submit
// The proof is generated BEFORE anything touches the chain; a violating
// order dies inside the prover and never exists on-chain.
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Account,
  type Chain,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { decodeSigned, toHex32 } from "./constants.js";
import { Order, PolicyParams } from "./commitments.js";
import { MandateViolationError, PolicyProver } from "./prover.js";
import { Strategy } from "./strategies.js";

export const auctionAbi = parseAbi([
  "function submitOrder(bytes32 agentId, bytes32 orderCommitment, bytes proof)",
  "function currentEpoch() view returns (uint64)",
  "function phase() view returns (uint8)",
  "function breaker() view returns (bool)",
  "function stateRootOf(bytes32) view returns (bytes32)",
]);

export interface AgentConfig {
  name: string;
  agentId: Hex; // Poseidon2(pk_agent, salt), bytes32
  sessionKey: Hex; // private key of the session EOA
  auction: Hex;
  rpcUrl: string;
  sequencerUrl: string;
  chain: Chain;
  market: bigint;
  policy: PolicyParams; // plaintext mandate handed over by the principal
  orderSaltBase: bigint;
}

interface PortfolioResponse {
  positionEnc: string;
  dailyPnlEnc: string;
  stateIndex: number;
  statePath: string[];
  stateRoot: string;
  whitelistIndex: number;
  whitelistPath: string[];
}

interface StatusResponse {
  midPrice: number;
  lastClearingPrice: number | null;
}

export class AgentRunner {
  private publicClient: PublicClient;
  private wallet: WalletClient<Transport, Chain, Account>;
  private lastActedEpoch = 0n;
  private saltCounter = 0n;
  private running = false;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly strategy: Strategy,
    private readonly prover: PolicyProver,
  ) {
    // fast receipt polling: local chains mine instantly, and viem's 4s
    // default would waste most of a batch epoch per transaction
    this.publicClient = createPublicClient({ chain: cfg.chain, transport: http(cfg.rpcUrl), pollingInterval: 200 });
    this.wallet = createWalletClient({
      account: privateKeyToAccount(cfg.sessionKey),
      chain: cfg.chain,
      transport: http(cfg.rpcUrl),
      pollingInterval: 200,
    });
  }

  log(msg: string): void {
    console.log(`[${new Date().toISOString()}] [${this.cfg.name}/${this.strategy.name}] ${msg}`);
  }

  async start(pollMs = 500): Promise<void> {
    this.running = true;
    this.log(`runner started, agentId=${this.cfg.agentId}`);
    while (this.running) {
      try {
        await this.tick();
      } catch (e) {
        this.log(`tick error: ${(e as Error).message}`);
      }
      await sleep(pollMs);
    }
  }

  stop(): void {
    this.running = false;
  }

  private async tick(): Promise<void> {
    const [epoch, phase] = await Promise.all([
      this.publicClient.readContract({ address: this.cfg.auction, abi: auctionAbi, functionName: "currentEpoch" }),
      this.publicClient.readContract({ address: this.cfg.auction, abi: auctionAbi, functionName: "phase" }),
    ]);
    if (phase !== 0 || BigInt(epoch) <= this.lastActedEpoch) return; // not a fresh commit window
    this.lastActedEpoch = BigInt(epoch);
    await this.actOnEpoch(BigInt(epoch));
  }

  /** read state → decide → prove → commit → submit */
  private async actOnEpoch(epoch: bigint): Promise<void> {
    // 1. read state: on-chain root + breaker, sequencer portfolio & oracle
    const [breaker, onchainRoot] = await Promise.all([
      this.publicClient.readContract({ address: this.cfg.auction, abi: auctionAbi, functionName: "breaker" }),
      this.publicClient.readContract({
        address: this.cfg.auction,
        abi: auctionAbi,
        functionName: "stateRootOf",
        args: [this.cfg.agentId],
      }),
    ]);
    const pf = await getJson<PortfolioResponse>(`${this.cfg.sequencerUrl}/portfolio/${this.cfg.agentId}`);
    const status = await getJson<StatusResponse>(`${this.cfg.sequencerUrl}/status`);

    // the sequencer serves Merkle paths, but the ROOT of record is on-chain:
    // refuse to prove against anything else
    if (BigInt(pf.stateRoot) !== BigInt(onchainRoot)) {
      this.log(`sequencer root ${pf.stateRoot} != on-chain root ${onchainRoot}; skipping epoch ${epoch}`);
      return;
    }

    const positionEnc = BigInt(pf.positionEnc);
    const dailyPnlEnc = BigInt(pf.dailyPnlEnc);

    // 2. decide
    const orders = this.strategy.decide({
      epoch,
      market: this.cfg.market,
      midPrice: status.midPrice,
      lastClearingPrice: status.lastClearingPrice,
      position: decodeSigned(positionEnc),
      dailyPnl: decodeSigned(dailyPnlEnc),
      breaker,
      policy: this.cfg.policy,
    });
    if (orders.length === 0) return;

    for (const order of orders) {
      const orderSalt = this.cfg.orderSaltBase + this.saltCounter++;
      // 3. prove compliance (violating orders die here, off-chain)
      let proof: Hex, oc: bigint;
      try {
        const res = await this.prover.prove({
          epoch,
          breaker,
          policy: this.cfg.policy,
          order,
          orderSalt,
          whitelistIndex: pf.whitelistIndex,
          whitelistPath: pf.whitelistPath.map(BigInt),
          positionEnc,
          dailyPnlEnc,
          stateIndex: pf.stateIndex,
          statePath: pf.statePath.map(BigInt),
          stateRoot: BigInt(pf.stateRoot),
        });
        proof = res.proof;
        oc = res.orderCommitment;
      } catch (e) {
        if (e instanceof MandateViolationError) {
          this.log(
            `✗ PROVER REJECTED ${sideName(order.side)} ${order.size}@${order.limitPrice}: ${e.reason} — order never reaches the chain`,
          );
          continue;
        }
        throw e;
      }

      // 4-5. commit on-chain (proof-gated), then hand the plaintext
      // envelope to the sequencer for the reveal phase
      const ocHex = toHex32(oc);

      // the proof binds this epoch; if the window already closed while we
      // were proving, don't burn a tx on a guaranteed revert
      const [nowEpoch, nowPhase] = await Promise.all([
        this.publicClient.readContract({ address: this.cfg.auction, abi: auctionAbi, functionName: "currentEpoch" }),
        this.publicClient.readContract({ address: this.cfg.auction, abi: auctionAbi, functionName: "phase" }),
      ]);
      if (BigInt(nowEpoch) !== epoch || nowPhase !== 0) {
        this.log(`epoch ${epoch} closed while proving; dropping ${sideName(order.side)} ${order.size}@${order.limitPrice}`);
        continue;
      }

      let txHash: Hex;
      try {
        txHash = await this.wallet.writeContract({
          address: this.cfg.auction,
          abi: auctionAbi,
          functionName: "submitOrder",
          args: [this.cfg.agentId, ocHex, proof],
        });
      } catch (e) {
        this.log(`submit reverted (epoch-boundary race is the usual cause): ${firstLine((e as Error).message)}`);
        continue;
      }
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash: txHash });
      if (receipt.status !== "success") {
        this.log(`submit tx ${txHash.slice(0, 10)}… reverted on-chain; order not in batch`);
        continue;
      }

      await postJson(`${this.cfg.sequencerUrl}/envelope`, {
        agentId: this.cfg.agentId,
        orderCommitment: ocHex,
        epoch: epoch.toString(),
        market: order.market.toString(),
        side: order.side,
        size: order.size,
        limitPrice: order.limitPrice,
        orderSalt: orderSalt.toString(),
      });
      this.log(`✓ epoch ${epoch}: proved+committed ${sideName(order.side)} ${order.size}@${order.limitPrice} (${ocHex.slice(0, 10)}…)`);
    }
  }
}

function sideName(side: 0 | 1): string {
  return side === 0 ? "BUY" : "SELL";
}

function firstLine(s: string): string {
  return s.split("\n")[0].slice(0, 160);
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return (await res.json()) as T;
}

async function postJson(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${url} -> ${res.status}: ${await res.text()}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
