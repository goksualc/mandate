import type { MandateClientConfig } from "@0xgks/mandate-sdk";
export declare const DEFAULT_MARKET_MAP: Record<string, string>;
export interface MandateMcpConfig {
    client: MandateClientConfig;
    /** human-readable market symbol (e.g. "ETH/USDC") -> circuit market id (decimal string) */
    marketMap: Record<string, string>;
}
/**
 * Load and validate the server's configuration from environment variables.
 * Throws a descriptive Error (never containing key material) on the first
 * missing or malformed required variable — callers should treat this as a
 * fatal startup error.
 */
export declare function loadConfig(env?: NodeJS.ProcessEnv): MandateMcpConfig;
//# sourceMappingURL=config.d.ts.map