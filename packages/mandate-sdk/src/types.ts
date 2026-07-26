// Shared type surface for the MANDATE SDK.
//
// `Order` / `PolicyParams` are the internal, circuit-exact representations
// (bigint fields, matching circuits/policy_check/src/main.nr byte-for-byte).
// `MandateOrder` / `MandateClientConfig` are the public, string-friendly
// surface an agent or MCP server actually constructs.
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";

/** Internal order representation — must mirror the Noir circuit's field layout exactly. */
export interface Order {
  market: bigint;
  side: 0 | 1; // 0 = buy, 1 = sell
  size: number; // u32
  limitPrice: number; // u32
}

/** Plaintext mandate parameters — the opening of the on-chain policy commitment. */
export interface PolicyParams {
  whitelistRoot: bigint;
  maxOrderNotional: bigint;
  maxPosition: bigint;
  maxDailyLoss: bigint;
  policySalt: bigint;
}

// ── public API ──────────────────────────────────────────────────────

export type OrderSide = "buy" | "sell";

/** The order an agent/strategy hands to the SDK — human-friendly, string-encoded. */
export interface MandateOrder {
  /** circuit market id, as a decimal string (e.g. "1" for the demo's ETH market) */
  market: string;
  side: OrderSide;
  /** order size in whole circuit units (u32), as a decimal string */
  amount: string;
  /** limit price in whole circuit units (u32), as a decimal string */
  limitPrice: string;
}

export interface MandateClientConfig {
  /** Poseidon2(session pk, salt) — this agent's identity in the registry, bytes32 */
  agentId: `0x${string}`;
  sequencerUrl: string;
  rpcUrl: string;
  auctionAddress: `0x${string}`;
  registryAddress: `0x${string}`;
  sessionPrivateKey: `0x${string}`;
  /** plaintext mandate handed over by the principal — the policy commitment's opening */
  policy: PolicyParams;
  /** path to the Noir circuit project (containing Nargo.toml) used for proving */
  circuitDir: string;
  /** viem chain descriptor; defaults to the local anvil/foundry chain used by the demo */
  chain?: Chain;
  /** override the `nargo` binary (defaults to $NARGO_BIN or "nargo") */
  nargoBin?: string;
  /** override the `bb` binary (defaults to $BB_BIN or "bb") */
  bbBin?: string;
  /** base counter for per-order salts; defaults to Date.now() * 1e6 at construction */
  orderSaltBase?: bigint;
  /** inject a viem public client (tests / advanced use); built from rpcUrl+chain otherwise */
  publicClient?: PublicClient;
  /** inject a viem wallet client (tests / advanced use); built from sessionPrivateKey otherwise */
  walletClient?: WalletClient<Transport, Chain, Account>;
  /** inject a fetch implementation (tests / advanced use); defaults to the global fetch */
  fetch?: typeof fetch;
}

export interface ProveAndSubmitResult {
  epoch: bigint;
  orderCommitment: `0x${string}`;
  proof: `0x${string}`;
  /** [policy_commitment, state_root, order_commitment, epoch, breaker] */
  publicInputs: `0x${string}`[];
  txHash: `0x${string}`;
}
