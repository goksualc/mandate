export interface ClassifiedError {
    reason: string;
}
/**
 * Log full detail to stderr, and return a short, sanitized reason string
 * safe to send back through an MCP tool result.
 */
export declare function classifyError(e: unknown): ClassifiedError;
//# sourceMappingURL=errors.d.ts.map