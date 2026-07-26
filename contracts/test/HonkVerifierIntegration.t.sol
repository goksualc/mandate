// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {HonkVerifier} from "../src/HonkVerifier.sol";

/// @notice Verifies the REAL UltraHonk proof produced by `bb prove -t evm`
/// for circuits/policy_check against the auto-generated Solidity verifier.
/// Requires the circuit artifacts to exist:
///   cd circuits/policy_check && nargo execute && \
///   bb prove -t evm -b target/policy_check.json -w target/policy_check.gz --write_vk -o target/
contract HonkVerifierIntegrationTest is Test {
    HonkVerifier verifier;
    bytes proof;
    bytes32[] publicInputs;

    function setUp() public {
        verifier = new HonkVerifier();
        string memory root = vm.projectRoot();
        proof = vm.readFileBinary(string.concat(root, "/../circuits/policy_check/target/proof"));
        bytes memory pubBytes = vm.readFileBinary(string.concat(root, "/../circuits/policy_check/target/public_inputs"));
        require(pubBytes.length % 32 == 0, "public_inputs file must be 32-byte aligned");
        uint256 n = pubBytes.length / 32;
        for (uint256 i = 0; i < n; i++) {
            bytes32 word;
            assembly {
                word := mload(add(add(pubBytes, 0x20), mul(i, 0x20)))
            }
            publicInputs.push(word);
        }
    }

    function test_realProofVerifiesOnChain() public view {
        assertEq(publicInputs.length, 5, "fixture must carry exactly the 5 app-level public inputs");
        bool ok = verifier.verify(proof, publicInputs);
        assertTrue(ok, "bb-generated UltraHonk proof must verify in the generated Solidity verifier");
    }

    function test_tamperedPublicInputRejected() public {
        // flip the epoch public input: 5 -> 6
        publicInputs[3] = bytes32(uint256(6));
        try verifier.verify(proof, publicInputs) returns (bool ok) {
            assertFalse(ok, "proof bound to epoch 5 must not verify for epoch 6");
        } catch {
            // sumcheck failure reverts in the generated verifier: also correct
        }
    }

    function test_tamperedProofRejected() public {
        bytes memory bad = proof;
        bad[100] = bytes1(uint8(bad[100]) ^ 0xFF);
        try verifier.verify(bad, publicInputs) returns (bool ok) {
            assertFalse(ok, "corrupted proof bytes must not verify");
        } catch {
            // revert inside the verifier is an acceptable rejection
        }
    }
}
