// Reproducible local MANDATE stack: Anvil (persistent state) -> deploy
// contracts -> sequencer -> fresh demo agent (session key, policy,
// whitelist, registration) -> MCP env + MoonPay Agent config.
//
// Idempotent: re-running reuses an already-running Anvil/sequencer, an
// already-deployed contract pair (verified by bytecode), and an
// already-registered agent (verified on-chain) instead of regenerating
// secrets or re-deploying. Use `npm run local:reset -- --yes` to force a
// completely fresh start.
//
// Reuses, and does not reimplement: @0xgks/mandate-sdk's SparseMerkleTree,
// whitelistLeaf, policyCommitment, hash, toHex32 (commitment/Merkle logic);
// contracts/script/Deploy.s.sol (contract deployment); the broadcast-JSON
// address extraction pattern from demo/parse-addresses.ts; the
// MandateRegistry.register / BatchAuction ABI surface already used by
// demo/register.ts and sequencer/src/index.ts; the sequencer's own
// /join and /status endpoints for state anchoring and readiness.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, copyFileSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { foundry } from "viem/chains";
import { SparseMerkleTree, WHITELIST_DEPTH, whitelistLeaf, hash, policyCommitment, toHex32, type PolicyParams } from "@0xgks/mandate-sdk";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_DIR = resolve(ROOT, ".local");
const ANVIL_STATE = resolve(LOCAL_DIR, "anvil-state.json");
const ANVIL_PID = resolve(LOCAL_DIR, "anvil.pid");
const SEQUENCER_PID = resolve(LOCAL_DIR, "sequencer.pid");
const ANVIL_LOG = resolve(LOCAL_DIR, "anvil.log");
const SEQUENCER_LOG = resolve(LOCAL_DIR, "sequencer.log");
const ADDRESSES_FILE = resolve(LOCAL_DIR, "addresses.json");
const ENV_FILE = resolve(LOCAL_DIR, "mandate-mcp.env");
const CONFIG_FILE = resolve(LOCAL_DIR, "moonpay-agent-mandate.json");
const CIRCUIT_DIR = resolve(ROOT, "circuits", "policy_check");

const RPC_URL = "http://127.0.0.1:8545";
const ANVIL_PORT = 8545;
const SEQUENCER_PORT = 8787; // sequencer/src/index.ts: PORT env var, default 8787 (NOT 3000)
const SEQUENCER_URL = `http://127.0.0.1:${SEQUENCER_PORT}`;
const CHAIN_ID = 31337;

// Anvil's well-known, publicly-documented default test account #0 (mnemonic
// "test test test test test test test test test test test junk"). Used as
// deployer / sequencer-operator / registering-principal. This is the same
// convention demo/config.ts and demo/run.sh already use — never a personal
// wallet, never usable outside a throwaway local chain.
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

const registryAbi = parseAbi([
  "function isActive(bytes32) view returns (bool)",
  "function sessionKeyOf(bytes32) view returns (address)",
  "function policyCommitmentOf(bytes32) view returns (bytes32)",
  "function register(bytes32 agentId, address sessionKey, bytes32 policyCommitment)",
  "event AgentRegistered(bytes32 indexed agentId, address indexed principal, address sessionKey, bytes32 policyCommitment)",
]);
const auctionAbi = parseAbi([
  "function stateInitialized(bytes32) view returns (bool)",
  "function stateRootOf(bytes32) view returns (bytes32)",
]);

function log(msg: string): void {
  console.log(`[setup] ${msg}`);
}
function redact(hex: string): string {
  return hex.length > 10 ? `${hex.slice(0, 6)}...${hex.slice(-4)}` : "0x...";
}
function fail(msg: string): never {
  console.error(`[setup] FATAL: ${msg}`);
  process.exit(1);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitFor(check: () => Promise<boolean>, timeoutMs: number, description: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check().catch(() => false)) return;
    await sleep(300);
  }
  fail(`timed out waiting for: ${description}`);
}

async function isRpcUp(): Promise<boolean> {
  const client = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
  const id = await client.getChainId();
  return id === CHAIN_ID;
}
async function isSequencerUp(): Promise<boolean> {
  const res = await fetch(`${SEQUENCER_URL}/status`);
  if (!res.ok) return false;
  const body = (await res.json()) as { epoch?: string };
  return typeof body.epoch === "string";
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Only backs up + returns true (write needed) if content actually differs. */
function backupIfChanged(path: string, newContent: string): boolean {
  if (!existsSync(path)) return true;
  if (readFileSync(path, "utf8") === newContent) {
    log(`${path} unchanged — leaving as-is`);
    return false;
  }
  const backup = `${path}.bak.${Date.now()}`;
  copyFileSync(path, backup);
  log(`backed up existing ${path} -> ${backup}`);
  return true;
}

// ── 1. persistent Anvil ─────────────────────────────────────────────
async function ensureAnvil(): Promise<void> {
  if (await isRpcUp().catch(() => false)) {
    log(`Anvil already running on ${RPC_URL} (chainId ${CHAIN_ID}) — reusing`);
    return;
  }
  mkdirSync(LOCAL_DIR, { recursive: true });
  log(`starting Anvil on ${RPC_URL} with persistent state ${ANVIL_STATE}`);
  const out = openSync(ANVIL_LOG, "a");
  const child = spawn(
    "anvil",
    [
      "--host", "127.0.0.1",
      "--port", String(ANVIL_PORT),
      "--state", ANVIL_STATE,
      "--state-interval", "30",
      "--mnemonic", "test test test test test test test test test test test junk",
      "--silent",
    ],
    { detached: true, stdio: ["ignore", out, out] },
  );
  child.unref();
  writeFileSync(ANVIL_PID, String(child.pid));
  await waitFor(isRpcUp, 15_000, `anvil RPC at ${RPC_URL}`);
  log(`Anvil up (pid ${child.pid})`);
}

// ── 2. deploy contracts (or reuse if already deployed with bytecode) ──
interface Addresses {
  MockERC20: Hex;
  HonkVerifier: Hex;
  MandateRegistry: Hex;
  BatchAuction: Hex;
}

async function hasBytecode(publicClient: ReturnType<typeof createPublicClient>, address: Hex): Promise<boolean> {
  const code = await publicClient.getBytecode({ address });
  return !!code && code !== "0x";
}

async function ensureContracts(): Promise<Addresses> {
  const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL) });

  if (existsSync(ADDRESSES_FILE)) {
    const cached = JSON.parse(readFileSync(ADDRESSES_FILE, "utf8")) as Addresses;
    const registryOk = await hasBytecode(publicClient, cached.MandateRegistry);
    const auctionOk = await hasBytecode(publicClient, cached.BatchAuction);
    if (registryOk && auctionOk) {
      log(`reusing already-deployed contracts from ${ADDRESSES_FILE}`);
      return cached;
    }
    log("cached addresses.json present but bytecode missing (fresh chain state) — redeploying");
  }

  log("deploying contracts via contracts/script/Deploy.s.sol");
  execFileSync(
    "forge",
    ["script", "script/Deploy.s.sol", "--rpc-url", RPC_URL, "--broadcast"],
    { cwd: resolve(ROOT, "contracts"), env: { ...process.env, PRIVATE_KEY: DEPLOYER_KEY }, stdio: "pipe" },
  );

  // Parse Foundry's own broadcast JSON (same approach as demo/parse-addresses.ts)
  // rather than scraping console output.
  const broadcastPath = resolve(ROOT, "contracts", "broadcast", "Deploy.s.sol", String(CHAIN_ID), "run-latest.json");
  const broadcast = JSON.parse(readFileSync(broadcastPath, "utf8")) as {
    transactions: { transactionType: string; contractName?: string; contractAddress?: string }[];
  };
  const out: Record<string, string> = {};
  for (const tx of broadcast.transactions) {
    if (tx.transactionType === "CREATE" && tx.contractName && tx.contractAddress) {
      out[tx.contractName] = tx.contractAddress;
    }
  }
  for (const required of ["MockERC20", "HonkVerifier", "MandateRegistry", "BatchAuction"]) {
    if (!out[required]) fail(`deploy broadcast is missing ${required}`);
  }
  const addresses = out as unknown as Addresses;

  for (const [name, addr] of Object.entries(addresses)) {
    const ok = await hasBytecode(publicClient, addr as Hex);
    if (!ok) fail(`deployed ${name} at ${addr} has no bytecode — deployment did not land`);
  }

  writeFileSync(ADDRESSES_FILE, JSON.stringify(addresses, null, 2));
  log(`deployed and verified: Registry=${addresses.MandateRegistry} Auction=${addresses.BatchAuction}`);
  return addresses;
}

// ── 3. circuit path ─────────────────────────────────────────────────
function ensureCircuit(): string {
  if (!existsSync(resolve(CIRCUIT_DIR, "Nargo.toml"))) {
    fail(`expected Nargo.toml at ${CIRCUIT_DIR} (MandateClientConfig.circuitDir must point at the directory containing it, per packages/mandate-sdk/src/types.ts + prover.ts)`);
  }
  const acir = resolve(CIRCUIT_DIR, "target", "policy_check.json");
  const vk = resolve(CIRCUIT_DIR, "target", "vk");
  if (!existsSync(acir)) {
    log("compiling circuit (target/policy_check.json missing)");
    execFileSync("nargo", ["compile"], { cwd: CIRCUIT_DIR, stdio: "inherit" });
  }
  if (!existsSync(vk)) {
    log("writing verification key (target/vk missing)");
    execFileSync("bb", ["write_vk", "-t", "evm", "-b", acir, "-o", resolve(CIRCUIT_DIR, "target")], { stdio: "inherit" });
  }
  log("running `nargo check` and `nargo test` against the circuit");
  execFileSync("nargo", ["check"], { cwd: CIRCUIT_DIR, stdio: "inherit" });
  execFileSync("nargo", ["test"], { cwd: CIRCUIT_DIR, stdio: "inherit" });
  return CIRCUIT_DIR;
}

// ── 4. session key + policy + whitelist + salt (idempotent: reuse if
// an env file from a prior run already has them) ────────────────────
interface DemoSecrets {
  sessionKey: Hex;
  sessionAddr: Hex;
  policySalt: bigint;
  agentSalt: bigint;
}

function loadOrCreateSecrets(): DemoSecrets {
  const existing = readEnvFile(ENV_FILE);
  if (existing.MANDATE_SESSION_KEY && existing.MANDATE_POLICY_SALT && existing.__AGENT_SALT) {
    log("reusing session key / policy salt / agent salt from existing local env file (not rotating)");
    const sessionKey = existing.MANDATE_SESSION_KEY as Hex;
    return {
      sessionKey,
      sessionAddr: privateKeyToAccount(sessionKey).address,
      policySalt: BigInt(existing.MANDATE_POLICY_SALT),
      agentSalt: BigInt(existing.__AGENT_SALT),
    };
  }
  log("generating a fresh test-only session key (viem generatePrivateKey())");
  const sessionKey = generatePrivateKey();
  const sessionAddr = privateKeyToAccount(sessionKey).address;
  const policySalt = BigInt(`0x${randomBytes(32).toString("hex")}`);
  const agentSalt = BigInt(`0x${randomBytes(16).toString("hex")}`);
  log(`session signer address: ${sessionAddr} (private key redacted: ${redact(sessionKey)})`);
  return { sessionKey, sessionAddr, policySalt, agentSalt };
}

/** The session signer must pay gas for submitOrder; fund it from the
 * deployer's practically-unlimited local Anvil balance if it's low. */
async function ensureSessionFunded(secrets: DemoSecrets): Promise<void> {
  const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
  const minBalance = 10n ** 18n; // 1 ETH
  const balance = await publicClient.getBalance({ address: secrets.sessionAddr });
  if (balance >= minBalance) {
    log(`session signer ${secrets.sessionAddr} already funded (${balance} wei) — skipping`);
    return;
  }
  log(`funding session signer ${secrets.sessionAddr} with 10 test ETH from the local deployer account`);
  const wallet = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), chain: foundry, transport: http(RPC_URL) });
  const txHash = await wallet.sendTransaction({ to: secrets.sessionAddr, value: 10n ** 19n });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") fail(`funding tx ${txHash} reverted`);
  log(`session signer funded (tx ${txHash})`);
}

function buildWhitelist(): SparseMerkleTree {
  // Same convention as demo/config.ts's demoWhitelist(): ETH=1 @ idx 0,
  // WBTC=2 @ idx 1 — the exact market ids used throughout the SDK's own
  // test fixtures (client.test.ts, selftest.ts).
  const wl = new SparseMerkleTree(WHITELIST_DEPTH);
  wl.set(0, whitelistLeaf(1n));
  wl.set(1, whitelistLeaf(2n));
  return wl;
}

// ── 5. register agent (idempotent) ──────────────────────────────────
async function ensureAgentRegistered(addresses: Addresses, secrets: DemoSecrets, policy: PolicyParams): Promise<Hex> {
  const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL) });
  const account = privateKeyToAccount(DEPLOYER_KEY);
  const wallet = createWalletClient({ account, chain: foundry, transport: http(RPC_URL) });

  const agentId = toHex32(hash([BigInt(secrets.sessionAddr), secrets.agentSalt]));
  const expectedCommitment = toHex32(policyCommitment(policy));

  const active = await publicClient.readContract({
    address: addresses.MandateRegistry,
    abi: registryAbi,
    functionName: "isActive",
    args: [agentId],
  });

  if (active) {
    const [sessionKeyOnChain, commitmentOnChain] = await Promise.all([
      publicClient.readContract({ address: addresses.MandateRegistry, abi: registryAbi, functionName: "sessionKeyOf", args: [agentId] }),
      publicClient.readContract({ address: addresses.MandateRegistry, abi: registryAbi, functionName: "policyCommitmentOf", args: [agentId] }),
    ]);
    if (sessionKeyOnChain.toLowerCase() !== secrets.sessionAddr.toLowerCase()) {
      fail(`agent ${agentId} is already active but its registered session key does not match the local secrets — refusing to proceed (would desync signer vs registry)`);
    }
    if (commitmentOnChain.toLowerCase() !== expectedCommitment.toLowerCase()) {
      fail(`agent ${agentId} is already active but its registered policy commitment does not match the locally computed one — refusing to proceed`);
    }
    log(`agent ${agentId} already registered and consistent — reusing (not re-registering)`);
    return agentId;
  }

  log(`registering fresh agent ${agentId}`);
  const txHash = await wallet.writeContract({
    address: addresses.MandateRegistry,
    abi: registryAbi,
    functionName: "register",
    args: [agentId, secrets.sessionAddr, expectedCommitment],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") fail(`register() tx ${txHash} reverted`);

  const registeredEvent = receipt.logs.find((l) => l.address.toLowerCase() === addresses.MandateRegistry.toLowerCase());
  if (!registeredEvent) fail("register() succeeded but no AgentRegistered log was found in the receipt");
  log(`AgentRegistered event confirmed on-chain (tx ${txHash})`);

  return agentId;
}

// ── 6. sequencer ─────────────────────────────────────────────────────
async function ensureSequencer(addresses: Addresses): Promise<void> {
  if (await isSequencerUp().catch(() => false)) {
    log(`sequencer already running on ${SEQUENCER_URL} — reusing`);
    return;
  }
  log(`starting sequencer on ${SEQUENCER_URL}`);
  const out = openSync(SEQUENCER_LOG, "a");
  const child = spawn(
    "npm", ["start", "-w", "sequencer"],
    {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", out, out],
      env: {
        ...process.env,
        AUCTION: addresses.BatchAuction,
        SEQUENCER_KEY: DEPLOYER_KEY,
        RPC_URL,
        EPOCH_MS: "10000",
        PORT: String(SEQUENCER_PORT),
      },
    },
  );
  child.unref();
  writeFileSync(SEQUENCER_PID, String(child.pid));
  await waitFor(isSequencerUp, 15_000, `sequencer /status at ${SEQUENCER_URL}`);
  log(`sequencer up (pid ${child.pid})`);
}

async function anchorInitialState(agentId: Hex): Promise<void> {
  const res = await fetch(`${SEQUENCER_URL}/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId }),
  });
  if (!res.ok) fail(`sequencer /join failed: ${res.status} ${await res.text()}`);
  const { stateRoot } = (await res.json()) as { stateRoot: string };
  log(`initial portfolio state root anchored: ${stateRoot}`);
}

// ── 7. verification pass before writing config ──────────────────────
async function verifyEverything(addresses: Addresses, agentId: Hex, secrets: DemoSecrets, policy: PolicyParams): Promise<void> {
  const publicClient = createPublicClient({ chain: foundry, transport: http(RPC_URL) });

  if (!(await isRpcUp())) fail("verification: RPC not responding");
  if (!(await hasBytecode(publicClient, addresses.MandateRegistry))) fail("verification: registry has no bytecode");
  if (!(await hasBytecode(publicClient, addresses.BatchAuction))) fail("verification: auction has no bytecode");
  if (!existsSync(CIRCUIT_DIR)) fail("verification: circuit path missing");

  const derivedAddr = privateKeyToAccount(secrets.sessionKey).address;
  if (derivedAddr.toLowerCase() !== secrets.sessionAddr.toLowerCase()) {
    fail("verification: session private key does not derive to the expected signer address");
  }

  const [active, sessionKeyOnChain, commitmentOnChain, stateInit, stateRoot] = await Promise.all([
    publicClient.readContract({ address: addresses.MandateRegistry, abi: registryAbi, functionName: "isActive", args: [agentId] }),
    publicClient.readContract({ address: addresses.MandateRegistry, abi: registryAbi, functionName: "sessionKeyOf", args: [agentId] }),
    publicClient.readContract({ address: addresses.MandateRegistry, abi: registryAbi, functionName: "policyCommitmentOf", args: [agentId] }),
    publicClient.readContract({ address: addresses.BatchAuction, abi: auctionAbi, functionName: "stateInitialized", args: [agentId] }),
    publicClient.readContract({ address: addresses.BatchAuction, abi: auctionAbi, functionName: "stateRootOf", args: [agentId] }),
  ]);
  if (!active) fail("verification: agent is not active on-chain");
  if (sessionKeyOnChain.toLowerCase() !== secrets.sessionAddr.toLowerCase()) fail("verification: on-chain session key mismatch");
  const expectedCommitment = toHex32(policyCommitment(policy));
  if (commitmentOnChain.toLowerCase() !== expectedCommitment.toLowerCase()) fail("verification: on-chain policy commitment mismatch");
  if (!stateInit) fail("verification: agent state not initialized on-chain");
  if (!(await isSequencerUp())) fail("verification: sequencer not responding");

  log("all verifications passed: agent active, session key authorized, policy commitment matches, state anchored, RPC + sequencer responsive");
  log(`  agent state root: ${stateRoot}`);
}

// ── 8. write files ───────────────────────────────────────────────────
function writeOutputs(addresses: Addresses, agentId: Hex, secrets: DemoSecrets, policy: PolicyParams): void {
  mkdirSync(LOCAL_DIR, { recursive: true });

  const envContent = [
    `MANDATE_AGENT_ID=${agentId}`,
    `MANDATE_SESSION_KEY=${secrets.sessionKey}`,
    `MANDATE_AUCTION_ADDRESS=${addresses.BatchAuction}`,
    `MANDATE_REGISTRY_ADDRESS=${addresses.MandateRegistry}`,
    `MANDATE_CIRCUIT_PATH=${CIRCUIT_DIR}`,
    `MANDATE_WHITELIST_ROOT=${toHex32(policy.whitelistRoot)}`,
    `MANDATE_MAX_ORDER_NOTIONAL=${policy.maxOrderNotional}`,
    `MANDATE_MAX_POSITION=${policy.maxPosition}`,
    `MANDATE_MAX_DAILY_LOSS=${policy.maxDailyLoss}`,
    `MANDATE_POLICY_SALT=${toHex32(policy.policySalt)}`,
    `MANDATE_RPC_URL=${RPC_URL}`,
    `MANDATE_SEQUENCER_URL=${SEQUENCER_URL}`,
    `# internal bookkeeping (idempotency only — not an MCP config var):`,
    `__AGENT_SALT=${secrets.agentSalt}`,
    "",
  ].join("\n");

  if (backupIfChanged(ENV_FILE, envContent)) {
    writeFileSync(ENV_FILE, envContent, { mode: 0o600 });
  }
  chmodSync(ENV_FILE, 0o600);

  const mcpConfig = {
    mcpServers: {
      mandate: {
        command: "npx",
        args: ["-y", "@0xgks/mandate-mcp@0.1.0"],
        env: {
          MANDATE_AGENT_ID: agentId,
          MANDATE_SESSION_KEY: secrets.sessionKey,
          MANDATE_AUCTION_ADDRESS: addresses.BatchAuction,
          MANDATE_REGISTRY_ADDRESS: addresses.MandateRegistry,
          MANDATE_CIRCUIT_PATH: CIRCUIT_DIR,
          MANDATE_WHITELIST_ROOT: toHex32(policy.whitelistRoot),
          MANDATE_MAX_ORDER_NOTIONAL: policy.maxOrderNotional.toString(),
          MANDATE_MAX_POSITION: policy.maxPosition.toString(),
          MANDATE_MAX_DAILY_LOSS: policy.maxDailyLoss.toString(),
          MANDATE_POLICY_SALT: toHex32(policy.policySalt),
          MANDATE_RPC_URL: RPC_URL,
          MANDATE_SEQUENCER_URL: SEQUENCER_URL,
        },
      },
    },
  };
  const configContent = JSON.stringify(mcpConfig, null, 2);
  if (backupIfChanged(CONFIG_FILE, configContent)) {
    writeFileSync(CONFIG_FILE, configContent, { mode: 0o600 });
  }
  chmodSync(CONFIG_FILE, 0o600);

  log(`wrote ${ENV_FILE} (chmod 600)`);
  log(`wrote ${CONFIG_FILE} (chmod 600)`);
}

async function main(): Promise<void> {
  mkdirSync(LOCAL_DIR, { recursive: true });
  log(`repository root: ${ROOT}`);

  await ensureAnvil();
  const addresses = await ensureContracts();
  const circuitPath = ensureCircuit();

  const secrets = loadOrCreateSecrets();
  await ensureSessionFunded(secrets);
  const whitelist = buildWhitelist();
  const policy: PolicyParams = {
    whitelistRoot: whitelist.root(),
    maxOrderNotional: 1_000_000n,
    maxPosition: 10_000n,
    maxDailyLoss: 500_000n,
    policySalt: secrets.policySalt,
  };
  log(`policy commitment: ${toHex32(policyCommitment(policy))}`);
  log(`whitelist root: ${toHex32(policy.whitelistRoot)}`);

  const agentId = await ensureAgentRegistered(addresses, secrets, policy);
  await ensureSequencer(addresses);
  await anchorInitialState(agentId);
  await verifyEverything(addresses, agentId, secrets, policy);
  writeOutputs(addresses, agentId, secrets, policy);

  console.log("");
  console.log("=== local MANDATE stack ready ===");
  console.log(`agentId:            ${agentId}`);
  console.log(`registry:           ${addresses.MandateRegistry}`);
  console.log(`auction:            ${addresses.BatchAuction}`);
  console.log(`circuit path:       ${circuitPath}`);
  console.log(`rpc:                ${RPC_URL}`);
  console.log(`sequencer:          ${SEQUENCER_URL}`);
  console.log(`session signer:     ${secrets.sessionAddr}`);
  console.log(`session key:        ${redact(secrets.sessionKey)} (full value in ${ENV_FILE})`);
  console.log(`policy salt:        ${redact(toHex32(secrets.policySalt))} (full value in ${ENV_FILE})`);
  console.log(`env file:           ${ENV_FILE}`);
  console.log(`moonpay config:     ${CONFIG_FILE}`);
}

main().catch((e) => {
  console.error("[setup] unexpected error:", e);
  process.exit(1);
});
