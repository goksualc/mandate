export declare const WHITELIST_DEPTH = 4;
export declare const STATE_DEPTH = 8;
export declare const OFFSET: bigint;
export declare const BN254_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export declare function toField(x: bigint): bigint;
export declare function toHex32(x: bigint): `0x${string}`;
/** offset-encode a signed integer as a u64 field value */
export declare function encodeSigned(x: bigint): bigint;
/** decode an offset-encoded u64 back to a signed integer */
export declare function decodeSigned(enc: bigint): bigint;
//# sourceMappingURL=constants.d.ts.map