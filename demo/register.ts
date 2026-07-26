// Registers the two demo agents in the MandateRegistry (as their
// principals), deploys + funds a MandateAccount per principal, and asks
// the sequencer to anchor each agent's initial (empty) portfolio root.
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { toHex32 } from "@mandate/agents";
import { AGENTS, agentIdOf, policyCommitmentOf, RPC_URL, SEQ_URL } from "./config.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const addresses = JSON.parse(readFileSync(resolve(__dir, ".addresses.json"), "utf8")) as Record<string, Hex>;

const registryAbi = parseAbi([
  "function register(bytes32 agentId, address sessionKey, bytes32 policyCommitment)",
  "function isActive(bytes32) view returns (bool)",
]);
const erc20Abi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);

function artifact(name: string): { abi: unknown[]; bytecode: Hex } {
  const j = JSON.parse(
    readFileSync(resolve(__dir, `../contracts/out/${name}.sol/${name}.json`), "utf8"),
  );
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
}

const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL), pollingInterval: 200 });

async function main() {
  for (const a of AGENTS) {
    const principal = privateKeyToAccount(a.principalKey);
    const wallet = createWalletClient({ account: principal, chain: foundry, transport: http(RPC_URL), pollingInterval: 200 });
    const agentId = toHex32(agentIdOf(a));

    const active = await publicClient.readContract({
      address: addresses.MandateRegistry,
      abi: registryAbi,
      functionName: "isActive",
      args: [agentId],
    });
    if (!active) {
      // 1. principal registers the agent + policy commitment
      let tx = await wallet.writeContract({
        address: addresses.MandateRegistry,
        abi: registryAbi,
        functionName: "register",
        args: [agentId, a.sessionAddr, toHex32(policyCommitmentOf(a))],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      console.log(`[register] ${a.name}: agentId=${agentId} policy=${toHex32(policyCommitmentOf(a)).slice(0, 10)}…`);

      // 2. principal deploys + funds a MandateAccount (escape-hatch vault)
      const acct = artifact("MandateAccount");
      tx = await wallet.deployContract({
        abi: acct.abi as never,
        bytecode: acct.bytecode,
        args: [principal.address],
      });
      const rec = await publicClient.waitForTransactionReceipt({ hash: tx });
      const acctAddr = rec.contractAddress!;
      tx = await wallet.writeContract({
        address: addresses.MockERC20,
        abi: erc20Abi,
        functionName: "mint",
        args: [acctAddr, 100_000_000_000n], // 100k mUSDC (6 decimals)
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      console.log(`[register] ${a.name}: MandateAccount ${acctAddr} funded with 100,000 mUSDC`);
    }

    // 3. sequencer anchors the initial portfolio root on-chain
    const res = await fetch(`${SEQ_URL}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId }),
    });
    if (!res.ok) throw new Error(`join failed for ${a.name}: ${await res.text()}`);
    const { stateRoot } = (await res.json()) as { stateRoot: string };
    console.log(`[register] ${a.name}: initial state root anchored ${stateRoot.slice(0, 10)}…`);
  }
  console.log("[register] done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
