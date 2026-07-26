// Read-only status check for the local MANDATE stack. Never mutates state.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { foundry } from "viem/chains";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_DIR = resolve(ROOT, ".local");
const ADDRESSES_FILE = resolve(LOCAL_DIR, "addresses.json");
const ENV_FILE = resolve(LOCAL_DIR, "mandate-mcp.env");
const CONFIG_FILE = resolve(LOCAL_DIR, "moonpay-agent-mandate.json");
const RPC_URL = "http://127.0.0.1:8545";
const SEQUENCER_URL = "http://127.0.0.1:8787";

const registryAbi = parseAbi(["function isActive(bytes32) view returns (bool)"]);

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function ok(label: string, pass: boolean, detail = ""): void {
  console.log(`  [${pass ? "OK  " : "FAIL"}] ${label}${detail ? " — " + detail : ""}`);
}

async function main(): Promise<void> {
  console.log("MANDATE local stack status\n");

  let rpcUp = false;
  try {
    const client = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
    const id = await client.getChainId();
    rpcUp = id === 31337;
    ok(`Anvil RPC (${RPC_URL})`, rpcUp, rpcUp ? `chainId=${id}` : "unreachable or wrong chain");
  } catch {
    ok(`Anvil RPC (${RPC_URL})`, false, "unreachable");
  }

  const addresses = existsSync(ADDRESSES_FILE) ? (JSON.parse(readFileSync(ADDRESSES_FILE, "utf8")) as Record<string, Hex>) : null;
  ok("addresses.json present", !!addresses, addresses ? ADDRESSES_FILE : "not found — run npm run local:start");

  if (rpcUp && addresses) {
    const client = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
    for (const name of ["MandateRegistry", "BatchAuction"] as const) {
      const addr = addresses[name];
      const code = addr ? await client.getBytecode({ address: addr }) : undefined;
      ok(`${name} bytecode`, !!code && code !== "0x", addr ?? "missing");
    }
  }

  const env = readEnvFile(ENV_FILE);
  ok("mandate-mcp.env present", !!env.MANDATE_AGENT_ID, ENV_FILE);

  if (rpcUp && addresses?.MandateRegistry && env.MANDATE_AGENT_ID) {
    const client = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
    const active = await client.readContract({
      address: addresses.MandateRegistry,
      abi: registryAbi,
      functionName: "isActive",
      args: [env.MANDATE_AGENT_ID as Hex],
    });
    ok("demo agent active", active, env.MANDATE_AGENT_ID);
  }

  let seqUp = false;
  try {
    const res = await fetch(`${SEQUENCER_URL}/status`);
    seqUp = res.ok;
    ok(`sequencer (${SEQUENCER_URL})`, seqUp, seqUp ? await res.text() : `HTTP ${res.status}`);
  } catch {
    ok(`sequencer (${SEQUENCER_URL})`, false, "unreachable");
  }

  ok("MoonPay Agent config present", existsSync(CONFIG_FILE), CONFIG_FILE);
  console.log("");
}

main().catch((e) => {
  console.error("[status] error:", e);
  process.exit(1);
});
