// Unit tests for the sparse Merkle tree (ZeroTree).
import { SparseMerkleTree } from "./merkle.js";
import { hash } from "./commitments.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

console.log("sparse merkle tree tests");

// empty tree root equals the zeros chain
const t = new SparseMerkleTree(8);
assert(t.root() === t.zerosRoot, "empty tree root must equal zeros[depth]");
assert(t.zeros[0] === 0n, "empty leaf value must be 0");
console.log("  ok  empty tree == ZeroTree root");

// single leaf: path verification round-trip at several indices
for (const idx of [0, 1, 5, 255]) {
  const t2 = new SparseMerkleTree(8);
  t2.set(idx, 12345n + BigInt(idx));
  const root = t2.root();
  const path = t2.path(idx);
  assert(
    SparseMerkleTree.computeRoot(12345n + BigInt(idx), idx, path) === root,
    `path round-trip must hold at index ${idx}`,
  );
}
console.log("  ok  single-leaf path round-trips (indices 0, 1, 5, 255)");

// multi-leaf consistency
const t3 = new SparseMerkleTree(8);
t3.set(0, 111n);
t3.set(1, 222n);
t3.set(200, 333n);
for (const [idx, leaf] of [
  [0, 111n],
  [1, 222n],
  [200, 333n],
] as const) {
  assert(
    SparseMerkleTree.computeRoot(leaf, idx, t3.path(idx)) === t3.root(),
    `multi-leaf path must verify at index ${idx}`,
  );
}
console.log("  ok  multi-leaf paths verify");

// updating a leaf changes the root; a wrong leaf under the old path fails
const before = t3.root();
t3.set(1, 999n);
assert(t3.root() !== before, "root must change when a leaf changes");
assert(
  SparseMerkleTree.computeRoot(222n, 1, t3.path(1)) !== t3.root(),
  "stale leaf must NOT verify against the new root (agents cannot lie)",
);
console.log("  ok  updates move the root; stale leaves do not verify");

// manual 2-level check against direct hashing
const t4 = new SparseMerkleTree(2);
t4.set(0, 7n);
t4.set(3, 9n);
const expected = hash([hash([7n, 0n]), hash([0n, 9n])]);
assert(t4.root() === expected, "depth-2 root must match hand-computed value");
console.log("  ok  hand-computed depth-2 root matches");

console.log("sparse merkle tree tests PASSED\n");
