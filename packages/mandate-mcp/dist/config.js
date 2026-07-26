import { toHex32 } from "@0xgks/mandate-sdk";
export const DEFAULT_MARKET_MAP = {
    "ETH/USDC": "1",
    ETH: "1",
    "WBTC/USDC": "2",
    WBTC: "2",
};
function readEnv(env, name) {
    const v = env[name];
    return v && v.trim() !== "" ? v.trim() : undefined;
}
function required(env, name) {
    const v = readEnv(env, name);
    if (v === undefined) {
        throw new Error(`missing required environment variable ${name}`);
    }
    return v;
}
function requiredAddress(env, name) {
    const raw = required(env, name);
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
        throw new Error(`environment variable ${name} must be a 0x-prefixed 20-byte address (got a value of length ${raw.length})`);
    }
    return raw;
}
/** accepts a 0x-prefixed bytes32 hex value OR a plain decimal id (padded via the SDK's toHex32) */
function requiredBytes32(env, name) {
    const raw = required(env, name);
    if (/^0x[0-9a-fA-F]{64}$/.test(raw))
        return raw;
    if (/^[0-9]+$/.test(raw))
        return toHex32(BigInt(raw));
    throw new Error(`environment variable ${name} must be a 0x-prefixed 32-byte hex value or a decimal integer`);
}
/** never logged or echoed back through any tool response */
function requiredPrivateKey(env, name) {
    const raw = required(env, name);
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
        throw new Error(`environment variable ${name} must be a 0x-prefixed 32-byte private key`);
    }
    return raw;
}
/** accepts a decimal integer or 0x-hex integer literal */
function requiredBigInt(env, name) {
    const raw = required(env, name);
    if (/^0x[0-9a-fA-F]+$/.test(raw) || /^[0-9]+$/.test(raw))
        return BigInt(raw);
    throw new Error(`environment variable ${name} must be a decimal integer or 0x-hex value, got "${raw}"`);
}
function loadMarketMap(env) {
    const raw = readEnv(env, "MANDATE_MARKET_MAP");
    if (!raw)
        return DEFAULT_MARKET_MAP;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error("MANDATE_MARKET_MAP must be valid JSON mapping market symbols to circuit market ids");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("MANDATE_MARKET_MAP must be a JSON object mapping market symbols to circuit market ids");
    }
    return { ...DEFAULT_MARKET_MAP, ...parsed };
}
/**
 * Load and validate the server's configuration from environment variables.
 * Throws a descriptive Error (never containing key material) on the first
 * missing or malformed required variable — callers should treat this as a
 * fatal startup error.
 */
export function loadConfig(env = process.env) {
    const agentId = requiredBytes32(env, "MANDATE_AGENT_ID");
    const sessionPrivateKey = requiredPrivateKey(env, "MANDATE_SESSION_KEY");
    const auctionAddress = requiredAddress(env, "MANDATE_AUCTION_ADDRESS");
    const registryAddress = requiredAddress(env, "MANDATE_REGISTRY_ADDRESS");
    const circuitDir = required(env, "MANDATE_CIRCUIT_PATH");
    const policy = {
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
