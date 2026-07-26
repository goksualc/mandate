// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IMandateVerifier} from "./interfaces/IMandateVerifier.sol";

/// @notice Configurable verifier for development and tests.
/// Default behaviour: accept everything. Can be flipped to reject
/// everything, or to reject one specific proof (by keccak of its bytes).
contract MockVerifier is IMandateVerifier {
    bool public rejectAll;
    mapping(bytes32 proofHash => bool) public rejectedProofs;

    function setRejectAll(bool v) external {
        rejectAll = v;
    }

    function setRejectProof(bytes calldata proof, bool v) external {
        rejectedProofs[keccak256(proof)] = v;
    }

    function verify(bytes calldata proof, bytes32[] calldata) external view returns (bool) {
        if (rejectAll) return false;
        return !rejectedProofs[keccak256(proof)];
    }
}
