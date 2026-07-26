// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console} from "forge-std/Script.sol";
import {MandateRegistry} from "../src/MandateRegistry.sol";
import {BatchAuction} from "../src/BatchAuction.sol";
import {MandateAccount} from "../src/MandateAccount.sol";
import {MockERC20} from "../src/MockERC20.sol";
import {HonkVerifier} from "../src/HonkVerifier.sol";
import {IMandateVerifier} from "../src/interfaces/IMandateVerifier.sol";

/// @notice Deploys the full MANDATE stack with the REAL UltraHonk verifier.
/// env:
///   PRIVATE_KEY  deployer/owner key
///   SEQUENCER    sequencer address (defaults to deployer)
contract Deploy is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address sequencer = vm.envOr("SEQUENCER", deployer);

        vm.startBroadcast(pk);

        MockERC20 usdc = new MockERC20("Mock USDC", "mUSDC", 6);
        HonkVerifier verifier = new HonkVerifier();
        MandateRegistry registry = new MandateRegistry();
        BatchAuction auction = new BatchAuction(registry, IMandateVerifier(address(verifier)), sequencer);
        registry.setAuction(address(auction));

        vm.stopBroadcast();

        console.log("MockERC20 (mUSDC):", address(usdc));
        console.log("HonkVerifier:     ", address(verifier));
        console.log("MandateRegistry:  ", address(registry));
        console.log("BatchAuction:     ", address(auction));
        console.log("Sequencer:        ", sequencer);
    }
}
