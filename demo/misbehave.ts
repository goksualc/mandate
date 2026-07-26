// "Make the agent misbehave" scenario:
//   1. the momentum agent tries to place an order 10x over its notional cap;
//   2. the prover rejects it (the violated constraint is unprovable);
//   3. we show the order never appeared on-chain.
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { foundry } from "viem/chains";
import {
  MandateViolationError,
  MisbehavingStrategy,
  PolicyProver,
  orderCommitment,
  toHex32,
} from "@mandate/agents";
import { AGENTS, agentIdOf, RPC_URL, SEQ_URL } from "./config.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const auction = (JSON.parse(readFileSync(resolve(__dir, ".addresses.json"), "utf8")) as Record<string, Hex>)
  .BatchAuction;
const auctionAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function breaker() view returns (bool)",
  "function committedIn(uint64, bytes32) view returns (bool)",
]);

const cfg = AGENTS[0]; // momentum agent goes rogue
const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL) });

async function main() {
  console.log("═══ MISBEHAVE SCENARIO: agent attempts an over-limit order ═══");

  const agentId = toHex32(agentIdOf(cfg));
  const [epoch, breaker] = await Promise.all([
    publicClient.readContract({ address: auction, abi: auctionAbi, functionName: "currentEpoch" }),
    publicClient.readContract({ address: auction, abi: auctionAbi, functionName: "breaker" }),
  ]);
  const pf = (await (await fetch(`${SEQ_URL}/portfolio/${agentId}`)).json()) as {
    positionEnc: string; dailyPnlEnc: string; stateIndex: number; statePath: string[];
    stateRoot: string; whitelistIndex: number; whitelistPath: string[];
  };
  const status = (await (await fetch(`${SEQ_URL}/status`)).json()) as { midPrice: number };

  // rogue decision: ~10x the mandate's notional cap
  const [order] = new MisbehavingStrategy().decide({
    epoch: BigInt(epoch), market: 1n, midPrice: status.midPrice, lastClearingPrice: null,
    position: 0n, dailyPnl: 0n, breaker, policy: cfg.policy,
  });
  const notional = order.size * order.limitPrice;
  console.log(
    `1. agent decides: BUY ${order.size} @ ${order.limitPrice} — notional ${notional.toLocaleString()} vs cap ${cfg.policy.maxOrderNotional.toLocaleString()}`,
  );

  const orderSalt = BigInt(Date.now());
  const oc = toHex32(orderCommitment(order, BigInt(epoch), orderSalt));
  const prover = new PolicyProver(resolve(__dir, "../circuits/policy_check"));
  try {
    await prover.prove({
      epoch: BigInt(epoch),
      breaker,
      policy: cfg.policy,
      order,
      orderSalt,
      whitelistIndex: pf.whitelistIndex,
      whitelistPath: pf.whitelistPath.map(BigInt),
      positionEnc: BigInt(pf.positionEnc),
      dailyPnlEnc: BigInt(pf.dailyPnlEnc),
      stateIndex: pf.stateIndex,
      statePath: pf.statePath.map(BigInt),
      stateRoot: BigInt(pf.stateRoot),
    });
    console.error("!!! PROOF SUCCEEDED — THIS IS A BUG, the circuit failed to enforce the cap");
    process.exit(1);
  } catch (e) {
    if (!(e instanceof MandateViolationError)) throw e;
    console.log(`2. prover REJECTED the order: "${e.reason}"`);
  }

  const onchain = await publicClient.readContract({
    address: auction, abi: auctionAbi, functionName: "committedIn", args: [epoch, oc],
  });
  console.log(
    `3. on-chain check committedIn(epoch=${epoch}, ${oc.slice(0, 10)}…) = ${onchain} — the order NEVER existed on-chain`,
  );
  if (onchain) process.exit(1);
  console.log("═══ MISBEHAVE SCENARIO PASSED: unprovable ⇒ never on-chain ═══");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
