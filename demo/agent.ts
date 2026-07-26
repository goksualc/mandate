// Agent process entrypoint. env:
//   AGENT_NAME   momentum | maker
//   CIRCUIT_DIR  private working copy of circuits/policy_check
//   AUCTION      BatchAuction address
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { foundry } from "viem/chains";
import type { Hex } from "viem";
import {
  AgentRunner,
  MarketMakerStrategy,
  MomentumStrategy,
  PolicyProver,
  runSelfTest,
  toHex32,
} from "@mandate/agents";
import { AGENTS, agentIdOf, RPC_URL, SEQ_URL } from "./config.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const name = process.env.AGENT_NAME as "momentum" | "maker";
const cfg = AGENTS.find((a) => a.name === name);
if (!cfg) {
  console.error(`unknown AGENT_NAME '${name}' (momentum|maker)`);
  process.exit(1);
}
const circuitDir = process.env.CIRCUIT_DIR ?? resolve(__dir, "../circuits/policy_check");
const auction = (process.env.AUCTION ??
  (JSON.parse(readFileSync(resolve(__dir, ".addresses.json"), "utf8")) as Record<string, Hex>).BatchAuction) as Hex;

// commitment parity gate: refuse to run if TS and Noir disagree
runSelfTest();

const strategy = name === "momentum" ? new MomentumStrategy() : new MarketMakerStrategy();
const runner = new AgentRunner(
  {
    name,
    agentId: toHex32(agentIdOf(cfg)),
    sessionKey: cfg.sessionKey,
    auction,
    rpcUrl: RPC_URL,
    sequencerUrl: SEQ_URL,
    chain: foundry,
    market: 1n,
    policy: cfg.policy,
    orderSaltBase: BigInt(Date.now()) * 1_000_000n,
  },
  strategy,
  new PolicyProver(circuitDir),
);

runner.start().catch((e) => {
  console.error(e);
  process.exit(1);
});
