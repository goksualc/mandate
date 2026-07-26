// Typed environment configuration loader for the MANDATE MCP server.
//
// All chain/sequencer/circuit/key material is sourced ONLY from server-side
// environment variables — never from MCP tool arguments — so an MCP client
// can request an order but can never redirect the client at a different
// RPC/sequencer, substitute a different signer, or point at a different
// circuit. See src/tools.ts for the tool input schemas (order fields only).
//
// NOTE ON POLICY FIELDS: MandateClientConfig.policy (whitelistRoot,
// maxOrderNotional, maxPosition, maxDailyLoss, policySalt) is a *required*
// field of @0xgks/mandate-sdk's MandateClientConfig — proveAndSubmit uses it
// to compute the local policy commitment and check it against the on-chain
// registered one before ever proving. The SDK has no way to recover this
// plaintext from the chain (only the one-way commitment is on-chain), so
// this server requires five additional MANDATE_* variables beyond the ones
// enumerated in the integration brief to actually construct a MandateClient.
import type { MandateClientConfig, PolicyParams } from "@0xgks/mandate-sdk";
import { toHex32 } from "@0xgks/mandate-sdk";

type Hex = `0x${string}`;

export const DEFAULT_MARKET_MAP: Record<string, string> = {
  "ETH/USDC": "1",
  ETH: "1",
  "WBTC/USDC": "2",
  WBTC: "2",
};

export interface MandateMcpConfig {
  client: MandateClientConfig;
  /** human-readable market symbol (e.g. "ETH/USDC") -> circuit market id (decimal string) */
  marketMap: Record<string, string>;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v && v.trim() !== "" ? v.trim() : undefined;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = readEnv(env, name);
  if (v === undefined) {
    throw new Error(`missing required environment variable ${name}`);
  }
  return v;
}

function requiredAddress(env: NodeJS.ProcessEnv, name: string): Hex {
  const raw = required(env, name);
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new Error(`environment variable ${name} must be a 0x-prefixed 20-byte address (got a value of length ${raw.length})`);
  }
  return raw as Hex;
}

/** accepts a 0x-prefixed bytes32 hex value OR a plain decimal id (padded via the SDK's toHex32) */
function requiredBytes32(env: NodeJS.ProcessEnv, name: string): Hex {
  const raw = required(env, name);
  if (/^0x[0-9a-fA-F]{64}$/.test(raw)) return raw as Hex;
  if (/^[0-9]+$/.test(raw)) return toHex32(BigInt(raw));
  throw new Error(`environment variable ${name} must be a 0x-prefixed 32-byte hex value or a decimal integer`);
}

/** never logged or echoed back through any tool response */
function requiredPrivateKey(env: NodeJS.ProcessEnv, name: string): Hex {
  const raw = required(env, name);
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`environment variable ${name} must be a 0x-prefixed 32-byte private key`);
  }
  return raw as Hex;
}

/** accepts a decimal integer or 0x-hex integer literal */
function requiredBigInt(env: NodeJS.ProcessEnv, name: string): bigint {
  const raw = required(env, name);
  if (/^0x[0-9a-fA-F]+$/.test(raw) || /^[0-9]+$/.test(raw)) return BigInt(raw);
  throw new Error(`environment variable ${name} must be a decimal integer or 0x-hex value, got "${raw}"`);
}

function loadMarketMap(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = readEnv(env, "MANDATE_MARKET_MAP");
  if (!raw) return DEFAULT_MARKET_MAP;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MANDATE_MARKET_MAP must be valid JSON mapping market symbols to circuit market ids");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("MANDATE_MARKET_MAP must be a JSON object mapping market symbols to circuit market ids");
  }
  return { ...DEFAULT_MARKET_MAP, ...(parsed as Record<string, string>) };
}

/**
 * Load and validate the server's configuration from environment variables.
 * Throws a descriptive Error (never containing key material) on the first
 * missing or malformed required variable — callers should treat this as a
 * fatal startup error.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): MandateMcpConfig {
  const agentId = requiredBytes32(env, "MANDATE_AGENT_ID");
  const sessionPrivateKey = requiredPrivateKey(env, "MANDATE_SESSION_KEY");
  const auctionAddress = requiredAddress(env, "MANDATE_AUCTION_ADDRESS");
  const registryAddress = requiredAddress(env, "MANDATE_REGISTRY_ADDRESS");
  const circuitDir = required(env, "MANDATE_CIRCUIT_PATH");

  const policy: PolicyParams = {
    whitelistRoot: requiredBigInt(env, "MANDATE_WHITELIST_ROOT"),
    maxOrderNotional: requiredBigInt(env, "MANDATE_MAX_ORDER_NOTIONAL"),
    maxPosition: requiredBigInt(env, "MANDATE_MAX_POSITION"),
    maxDailyLoss: requiredBigInt(env, "MANDATE_MAX_DAILY_LOSS"),
    policySalt: requiredBigInt(env, "MANDATE_POLICY_SALT"),
  };

  const rpcUrl = readEnv(env, "MANDATE_RPC_URL") ?? "http://127.0.0.1:8545";
  const sequencerUrl = readEnv(env, "MANDATE_SEQUENCER_URL") ?? "http://127.0.0.1:8787";
  const nargoBin = readEnv(env, "MANDATE_NARGO_PATH");
  const bbBin = readEnv(env, "MANDATE_BB_PATH");

  return {
    client: {
      agentId,
      sequencerUrl,
      rpcUrl,
      auctionAddress,
      registryAddress,
      sessionPrivateKey,
      policy,
      circuitDir,
      nargoBin,
      bbBin,
    },
    marketMap: loadMarketMap(env),
  };
}
