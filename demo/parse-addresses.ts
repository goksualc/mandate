// Extracts deployed contract addresses from the forge broadcast file into
// demo/.addresses.json for the sequencer/agent/register scripts.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const broadcast = resolve(__dir, "../contracts/broadcast/Deploy.s.sol/31337/run-latest.json");
const j = JSON.parse(readFileSync(broadcast, "utf8")) as {
  transactions: { transactionType: string; contractName?: string; contractAddress?: string }[];
};

const out: Record<string, string> = {};
for (const tx of j.transactions) {
  if (tx.transactionType === "CREATE" && tx.contractName && tx.contractAddress) {
    out[tx.contractName] = tx.contractAddress;
  }
}
for (const required of ["MockERC20", "HonkVerifier", "MandateRegistry", "BatchAuction"]) {
  if (!out[required]) throw new Error(`missing ${required} in broadcast file`);
}
writeFileSync(resolve(__dir, ".addresses.json"), JSON.stringify(out, null, 2));
console.log("[addresses]", out);
