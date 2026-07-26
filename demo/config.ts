// Shared demo configuration: anvil's deterministic accounts, the demo
// mandates, and agent identities.
import {
  SparseMerkleTree,
  WHITELIST_DEPTH,
  whitelistLeaf,
  hash,
  policyCommitment,
  type PolicyParams,
} from "@mandate/agents";

export const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
export const SEQ_URL = process.env.SEQ_URL ?? "http://127.0.0.1:8787";

// anvil default keys (test mnemonic — NEVER real funds)
export const KEYS = {
  deployerAndSequencer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  principalMomentum: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  principalMaker: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  sessionMomentum: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  sessionMaker: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const;

export const SESSION_ADDR = {
  momentum: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  maker: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
} as const;

// demo whitelist: ETH (market id 1) and WBTC (market id 2)
export function demoWhitelist(): SparseMerkleTree {
  const wl = new SparseMerkleTree(WHITELIST_DEPTH);
  wl.set(0, whitelistLeaf(1n));
  wl.set(1, whitelistLeaf(2n));
  return wl;
}

export function demoPolicy(policySalt: bigint): PolicyParams {
  return {
    whitelistRoot: demoWhitelist().root(),
    maxOrderNotional: 1_000_000n,
    maxPosition: 1_000n,
    maxDailyLoss: 500n,
    policySalt,
  };
}

export interface DemoAgent {
  name: "momentum" | "maker";
  agentSalt: bigint;
  policy: PolicyParams;
  sessionKey: `0x${string}`;
  sessionAddr: `0x${string}`;
  principalKey: `0x${string}`;
}

export const AGENTS: DemoAgent[] = [
  {
    name: "momentum",
    agentSalt: 1001n,
    policy: demoPolicy(42n),
    sessionKey: KEYS.sessionMomentum,
    sessionAddr: SESSION_ADDR.momentum,
    principalKey: KEYS.principalMomentum,
  },
  {
    name: "maker",
    agentSalt: 1002n,
    policy: demoPolicy(43n),
    sessionKey: KEYS.sessionMaker,
    sessionAddr: SESSION_ADDR.maker,
    principalKey: KEYS.principalMaker,
  },
];

/** agent identity commitment: Poseidon2(session pk as field, salt) */
export function agentIdOf(a: DemoAgent): bigint {
  return hash([BigInt(a.sessionAddr), a.agentSalt]);
}

export function policyCommitmentOf(a: DemoAgent): bigint {
  return policyCommitment(a.policy);
}
