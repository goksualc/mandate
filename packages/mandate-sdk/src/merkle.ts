// Sparse Merkle tree with a ZeroTree: level-i root of an all-empty
// subtree is zeros[i], with zeros[0] = 0 (the empty leaf) and
// zeros[i+1] = Poseidon2(zeros[i], zeros[i]).
// Matches the Merkle logic of circuits/policy_check (left/right chosen by
// the index bit at each level, Poseidon2 two-child compression).
import { hash } from "./commitments.js";

export class SparseMerkleTree {
  readonly depth: number;
  readonly zeros: bigint[];
  private leaves = new Map<number, bigint>();

  constructor(depth: number) {
    this.depth = depth;
    this.zeros = [0n];
    for (let i = 1; i <= depth; i++) {
      this.zeros.push(hash([this.zeros[i - 1], this.zeros[i - 1]]));
    }
  }

  /** root of a completely empty tree — must match the circuit's view of emptiness */
  get zerosRoot(): bigint {
    return this.zeros[this.depth];
  }

  set(index: number, leaf: bigint): void {
    if (index < 0 || index >= 1 << this.depth) throw new Error(`leaf index ${index} out of range`);
    if (leaf === 0n) this.leaves.delete(index);
    else this.leaves.set(index, leaf);
  }

  get(index: number): bigint {
    return this.leaves.get(index) ?? 0n;
  }

  /** node covering leaves [idx * 2^level, (idx+1) * 2^level) */
  private node(level: number, idx: number): bigint {
    if (level === 0) return this.get(idx);
    // fast path: empty subtree
    const lo = idx << level;
    const hi = (idx + 1) << level;
    let empty = true;
    for (const k of this.leaves.keys()) {
      if (k >= lo && k < hi) {
        empty = false;
        break;
      }
    }
    if (empty) return this.zeros[level];
    return hash([this.node(level - 1, 2 * idx), this.node(level - 1, 2 * idx + 1)]);
  }

  root(): bigint {
    return this.node(this.depth, 0);
  }

  /** sibling path bottom-up, exactly what the circuit consumes */
  path(index: number): bigint[] {
    const siblings: bigint[] = [];
    let idx = index;
    for (let level = 0; level < this.depth; level++) {
      siblings.push(this.node(level, idx ^ 1));
      idx >>= 1;
    }
    return siblings;
  }

  /** recompute a root from a leaf + path (mirror of the circuit's merkle_root) */
  static computeRoot(leaf: bigint, index: number, siblings: bigint[]): bigint {
    let node = leaf;
    for (let i = 0; i < siblings.length; i++) {
      const bit = (index >> i) & 1;
      node = bit === 1 ? hash([siblings[i], node]) : hash([node, siblings[i]]);
    }
    return node;
  }
}
