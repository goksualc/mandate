export declare class SparseMerkleTree {
    readonly depth: number;
    readonly zeros: bigint[];
    private leaves;
    constructor(depth: number);
    /** root of a completely empty tree — must match the circuit's view of emptiness */
    get zerosRoot(): bigint;
    set(index: number, leaf: bigint): void;
    get(index: number): bigint;
    /** node covering leaves [idx * 2^level, (idx+1) * 2^level) */
    private node;
    root(): bigint;
    /** sibling path bottom-up, exactly what the circuit consumes */
    path(index: number): bigint[];
    /** recompute a root from a leaf + path (mirror of the circuit's merkle_root) */
    static computeRoot(leaf: bigint, index: number, siblings: bigint[]): bigint;
}
//# sourceMappingURL=merkle.d.ts.map