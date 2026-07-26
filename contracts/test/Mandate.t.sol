// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {MandateRegistry} from "../src/MandateRegistry.sol";
import {BatchAuction} from "../src/BatchAuction.sol";
import {MandateAccount} from "../src/MandateAccount.sol";
import {MockVerifier} from "../src/MockVerifier.sol";
import {IMandateVerifier} from "../src/interfaces/IMandateVerifier.sol";
import {MockERC20} from "../src/MockERC20.sol";

contract MandateTest is Test {
    MandateRegistry registry;
    BatchAuction auction;
    MockVerifier verifier;
    MockERC20 usdc;

    address principalA = makeAddr("principalA");
    address principalB = makeAddr("principalB");
    address sessionA = makeAddr("sessionA");
    address sessionB = makeAddr("sessionB");
    address sequencer = makeAddr("sequencer");
    address stranger = makeAddr("stranger");

    bytes32 constant AGENT_A = bytes32(uint256(0xA1));
    bytes32 constant AGENT_B = bytes32(uint256(0xB1));
    bytes32 constant POLICY_A = bytes32(uint256(0x1111));
    bytes32 constant POLICY_B = bytes32(uint256(0x2222));
    bytes32 constant ROOT_A = bytes32(uint256(0xAAAA));
    bytes32 constant ROOT_B = bytes32(uint256(0xBBBB));
    uint256 constant MARKET_ETH = 1;

    bytes proofOk = hex"01"; // MockVerifier accepts anything by default

    function setUp() public {
        registry = new MandateRegistry();
        verifier = new MockVerifier();
        usdc = new MockERC20("Mock USDC", "mUSDC", 6);
        auction = new BatchAuction(registry, verifier, sequencer);
        registry.setAuction(address(auction));

        vm.prank(principalA);
        registry.register(AGENT_A, sessionA, POLICY_A);
        vm.prank(principalB);
        registry.register(AGENT_B, sessionB, POLICY_B);

        vm.prank(sequencer);
        auction.initAgentState(AGENT_A, ROOT_A);
        vm.prank(sequencer);
        auction.initAgentState(AGENT_B, ROOT_B);
    }

    // ────────────────────────────────────────────────────────────────
    // MandateRegistry
    // ────────────────────────────────────────────────────────────────

    function test_registry_registerStoresAgent() public view {
        (address prin, address sess, bytes32 pol, bool revoked,,,,,) = registry.agents(AGENT_A);
        assertEq(prin, principalA, "principal must be the registering caller");
        assertEq(sess, sessionA, "session key must be stored");
        assertEq(pol, POLICY_A, "policy commitment must be stored");
        assertFalse(revoked, "fresh agent must not be revoked");
        assertTrue(registry.isActive(AGENT_A), "fresh agent must be active");
    }

    function test_registry_duplicateIdRejected() public {
        vm.prank(stranger);
        vm.expectRevert("MandateRegistry: agentId already registered");
        registry.register(AGENT_A, stranger, POLICY_B);
    }

    function test_registry_onlyPrincipalCanRevoke() public {
        vm.prank(stranger);
        vm.expectRevert("MandateRegistry: caller is not the agent's principal");
        registry.revoke(AGENT_A);

        vm.prank(principalA);
        registry.revoke(AGENT_A);
        assertFalse(registry.isActive(AGENT_A), "revoked agent must be inactive");
    }

    function test_registry_onlyAuctionWritesReputation() public {
        vm.prank(stranger);
        vm.expectRevert("MandateRegistry: only the auction may record reputation");
        registry.recordClearing(AGENT_A, 1, 1, 100);

        vm.prank(address(auction));
        registry.recordClearing(AGENT_A, 1, 2, 500);
        (,,,,, uint64 epochs, uint64 orders,, uint128 volume) = registry.agents(AGENT_A);
        assertEq(epochs, 1, "epoch counter must increment");
        assertEq(orders, 2, "order counter must accumulate");
        assertEq(volume, 500, "volume counter must accumulate");
    }

    // ────────────────────────────────────────────────────────────────
    // BatchAuction — proof gating (every rejection path)
    // ────────────────────────────────────────────────────────────────

    function test_auction_validProofEntersBatch() public {
        bytes32 oc = bytes32(uint256(1));
        vm.prank(sessionA);
        auction.submitOrder(AGENT_A, oc, proofOk);
        assertEq(auction.commitmentCount(), 1, "commitment must be stored");
        assertTrue(auction.committedIn(1, oc), "commitment must be marked for epoch 1");
    }

    function test_auction_invalidProofNeverEntersBatch() public {
        verifier.setRejectAll(true);
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: invalid compliance proof");
        auction.submitOrder(AGENT_A, bytes32(uint256(1)), proofOk);
        assertEq(auction.commitmentCount(), 0, "invalid proof must leave the batch empty");
    }

    function test_auction_publicInputsAreBoundByContract() public {
        // The contract, not the caller, assembles the public inputs. A
        // strict verifier accepts ONLY the exact expected 5-tuple, so the
        // submit succeeding proves the binding byte for byte.
        StrictVerifier strict = new StrictVerifier();
        BatchAuction a2 = new BatchAuction(registry, strict, sequencer);
        vm.prank(sequencer);
        a2.initAgentState(AGENT_A, ROOT_A);

        bytes32 oc = bytes32(uint256(42));
        strict.setExpected(
            [POLICY_A, ROOT_A, oc, bytes32(uint256(1)), bytes32(uint256(0))]
        );

        vm.prank(sessionA);
        a2.submitOrder(AGENT_A, oc, proofOk); // passes only if binding is exact
        assertEq(a2.commitmentCount(), 1, "exactly-bound public inputs must be accepted");

        // Now expect a DIFFERENT state root: the contract must still bind
        // its own stored root, so verification fails and the order is kept out.
        bytes32 oc2 = bytes32(uint256(43));
        strict.setExpected(
            [POLICY_A, bytes32(uint256(0xDEAD)), oc2, bytes32(uint256(1)), bytes32(uint256(0))]
        );
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: invalid compliance proof");
        a2.submitOrder(AGENT_A, oc2, proofOk);
    }

    function test_auction_breakerBitIsBound() public {
        StrictVerifier strict = new StrictVerifier();
        BatchAuction a2 = new BatchAuction(registry, strict, sequencer);
        vm.prank(sequencer);
        a2.initAgentState(AGENT_A, ROOT_A);
        a2.setBreaker(true);

        bytes32 oc = bytes32(uint256(7));
        // expectation says breaker=0 but the contract binds breaker=1 -> reject
        strict.setExpected([POLICY_A, ROOT_A, oc, bytes32(uint256(1)), bytes32(uint256(0))]);
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: invalid compliance proof");
        a2.submitOrder(AGENT_A, oc, proofOk);

        // matching breaker=1 expectation -> accepted
        strict.setExpected([POLICY_A, ROOT_A, oc, bytes32(uint256(1)), bytes32(uint256(1))]);
        vm.prank(sessionA);
        a2.submitOrder(AGENT_A, oc, proofOk);
        assertEq(a2.commitmentCount(), 1, "breaker=true must be bound into public inputs");
    }

    function test_auction_replayRejected() public {
        bytes32 oc = bytes32(uint256(1));
        vm.prank(sessionA);
        auction.submitOrder(AGENT_A, oc, proofOk);
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: order commitment already submitted (replay)");
        auction.submitOrder(AGENT_A, oc, proofOk);
    }

    function test_auction_revokedAgentRejected() public {
        vm.prank(principalA);
        registry.revoke(AGENT_A);
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: agent unknown or revoked");
        auction.submitOrder(AGENT_A, bytes32(uint256(1)), proofOk);
    }

    function test_auction_wrongSessionKeyRejected() public {
        vm.prank(stranger);
        vm.expectRevert("BatchAuction: caller is not the agent's session key");
        auction.submitOrder(AGENT_A, bytes32(uint256(1)), proofOk);
    }

    function test_auction_uninitializedStateRejected() public {
        bytes32 agentC = bytes32(uint256(0xC1));
        vm.prank(stranger);
        registry.register(agentC, stranger, POLICY_A);
        vm.prank(stranger);
        vm.expectRevert("BatchAuction: agent state not initialized");
        auction.submitOrder(agentC, bytes32(uint256(1)), proofOk);
    }

    function test_auction_commitClosedRejected() public {
        vm.prank(sequencer);
        auction.closeEpoch();
        vm.prank(sessionA);
        vm.expectRevert("BatchAuction: not in commit phase");
        auction.submitOrder(AGENT_A, bytes32(uint256(1)), proofOk);
    }

    // ────────────────────────────────────────────────────────────────
    // BatchAuction — reveal gating
    // ────────────────────────────────────────────────────────────────

    function test_auction_revealWithoutCommitmentRejected() public {
        vm.prank(sequencer);
        auction.closeEpoch();

        BatchAuction.RevealedOrder[] memory r = new BatchAuction.RevealedOrder[](1);
        r[0] = BatchAuction.RevealedOrder(AGENT_A, bytes32(uint256(999)), MARKET_ETH, 0, 3, 3120);
        vm.prank(sequencer);
        vm.expectRevert("BatchAuction: reveal has no matching proof-gated commitment");
        auction.revealOrders(r);
    }

    function test_auction_onlySequencerRevealsAndClears() public {
        vm.prank(stranger);
        vm.expectRevert("BatchAuction: caller is not the sequencer");
        auction.closeEpoch();

        vm.prank(sequencer);
        auction.closeEpoch();

        BatchAuction.RevealedOrder[] memory r = new BatchAuction.RevealedOrder[](0);
        vm.prank(stranger);
        vm.expectRevert("BatchAuction: caller is not the sequencer");
        auction.revealOrders(r);

        vm.prank(stranger);
        vm.expectRevert("BatchAuction: caller is not the sequencer");
        auction.clearEpoch(new bytes32[](0), new bytes32[](0));
    }

    // ────────────────────────────────────────────────────────────────
    // BatchAuction — full lifecycle & clearing math
    // ────────────────────────────────────────────────────────────────

    function _commitRevealTwoOrders(uint32 buyLimit, uint32 sellLimit, uint32 buySize, uint32 sellSize) internal {
        bytes32 ocBuy = bytes32(uint256(0xB01));
        bytes32 ocSell = bytes32(uint256(0x5E11));

        vm.prank(sessionA);
        auction.submitOrder(AGENT_A, ocBuy, proofOk);
        vm.prank(sessionB);
        auction.submitOrder(AGENT_B, ocSell, proofOk);

        vm.prank(sequencer);
        auction.closeEpoch();

        BatchAuction.RevealedOrder[] memory r = new BatchAuction.RevealedOrder[](2);
        r[0] = BatchAuction.RevealedOrder(AGENT_A, ocBuy, MARKET_ETH, 0, buySize, buyLimit);
        r[1] = BatchAuction.RevealedOrder(AGENT_B, ocSell, MARKET_ETH, 1, sellSize, sellLimit);
        vm.prank(sequencer);
        auction.revealOrders(r);
    }

    function test_auction_fullLifecycle_commitRevealClear() public {
        _commitRevealTwoOrders(3120, 3100, 5, 5);

        // clearing preview: candidates 3120 & 3100 both clear 5 units,
        // tie interval [3100, 3120] -> midpoint 3110
        (uint32 pStar, uint64 vol,) = auction.previewClearing();
        assertEq(pStar, 3110, "tie across [3100,3120] must clear at the midpoint");
        assertEq(vol, 5, "executed volume must be min(buy,sell)");

        bytes32[] memory ids = new bytes32[](2);
        ids[0] = AGENT_A;
        ids[1] = AGENT_B;
        bytes32[] memory roots = new bytes32[](2);
        roots[0] = bytes32(uint256(0xA2));
        roots[1] = bytes32(uint256(0xB2));

        vm.prank(sequencer);
        auction.clearEpoch(ids, roots);

        // epoch advanced, phase reopened, roots updated, reputation written
        assertEq(auction.currentEpoch(), 2, "epoch must advance after clearing");
        assertEq(uint8(auction.phase()), 0, "phase must return to Commit");
        assertEq(auction.stateRootOf(AGENT_A), roots[0], "agent A root must be updated by settlement");
        assertEq(auction.stateRootOf(AGENT_B), roots[1], "agent B root must be updated by settlement");

        (,,,,, uint64 epochsA, uint64 ordersA,, uint128 volA) = registry.agents(AGENT_A);
        assertEq(epochsA, 1, "agent A participated in one cleared epoch");
        assertEq(ordersA, 1, "agent A had one cleared order");
        assertEq(volA, uint128(5) * 3110, "agent A volume = filled * clearing price");
    }

    function test_auction_maxVolumePriceSelection() public {
        // Buys: 10 @ 3200, 10 @ 3100. Sells: 10 @ 3000, 10 @ 3150.
        // p=3100: buyVol 20@>=3100? buys 3200,3100 -> 20; sells <=3100: 10 -> vol 10
        // p=3150: buys >=3150: 10; sells <=3150: 20 -> vol 10
        // p=3000: buys 20, sells 10 -> 10 ; p=3200: buys 10, sells 20 -> 10
        // all tie at 10 across [3000,3200] -> midpoint 3100
        bytes32[4] memory ocs =
            [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)), bytes32(uint256(4))];
        vm.prank(sessionA);
        auction.submitOrder(AGENT_A, ocs[0], proofOk);
        vm.prank(sessionA);
        auction.submitOrder(AGENT_A, ocs[1], proofOk);
        vm.prank(sessionB);
        auction.submitOrder(AGENT_B, ocs[2], proofOk);
        vm.prank(sessionB);
        auction.submitOrder(AGENT_B, ocs[3], proofOk);

        vm.prank(sequencer);
        auction.closeEpoch();

        BatchAuction.RevealedOrder[] memory r = new BatchAuction.RevealedOrder[](4);
        r[0] = BatchAuction.RevealedOrder(AGENT_A, ocs[0], MARKET_ETH, 0, 10, 3200);
        r[1] = BatchAuction.RevealedOrder(AGENT_A, ocs[1], MARKET_ETH, 0, 10, 3100);
        r[2] = BatchAuction.RevealedOrder(AGENT_B, ocs[2], MARKET_ETH, 1, 10, 3000);
        r[3] = BatchAuction.RevealedOrder(AGENT_B, ocs[3], MARKET_ETH, 1, 10, 3150);
        vm.prank(sequencer);
        auction.revealOrders(r);

        (uint32 pStar, uint64 vol,) = auction.previewClearing();
        assertEq(vol, 10, "max executable volume must be found");
        assertEq(pStar, 3100, "midpoint of the max-volume tie interval [3000,3200]");
    }

    function test_auction_noCrossNoClearing() public {
        // buy 3000 < sell 3200: no overlap, zero volume
        _commitRevealTwoOrders(3000, 3200, 5, 5);
        (uint32 pStar, uint64 vol,) = auction.previewClearing();
        assertEq(vol, 0, "non-crossing book must clear zero volume");
        assertEq(pStar, 0, "no clearing price when volume is zero");

        // clearing still advances the epoch (empty batch is fine)
        vm.prank(sequencer);
        auction.clearEpoch(new bytes32[](0), new bytes32[](0));
        assertEq(auction.currentEpoch(), 2, "epoch must advance even without volume");
    }

    // ────────────────────────────────────────────────────────────────
    // MandateAccount — authority & escape hatch
    // ────────────────────────────────────────────────────────────────

    function test_account_sessionKeyHasZeroAuthorityOverFunds() public {
        vm.prank(principalA);
        MandateAccount acct = new MandateAccount(principalA);
        usdc.mint(address(acct), 1_000e6);

        vm.prank(sessionA);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.escapeHatch(address(usdc));

        vm.prank(sessionA);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.execute(address(usdc), 0, abi.encodeCall(MockERC20.transfer, (sessionA, 1_000e6)));

        assertEq(usdc.balanceOf(address(acct)), 1_000e6, "session key must not be able to move funds");
    }

    function test_account_escapeHatchWorksWithDeadInfrastructure() public {
        vm.prank(principalA);
        MandateAccount acct = new MandateAccount(principalA);
        usdc.mint(address(acct), 1_000e6);
        vm.deal(address(acct), 1 ether);

        // simulate total infrastructure failure: verifier bricked,
        // sequencer never advances the epoch, agent revoked
        verifier.setRejectAll(true);
        vm.prank(principalA);
        registry.revoke(AGENT_A);

        vm.prank(principalA);
        acct.escapeHatch(address(usdc));
        vm.prank(principalA);
        acct.escapeHatch(address(0));

        assertEq(usdc.balanceOf(principalA), 1_000e6, "escape hatch must return all tokens to the owner");
        assertEq(principalA.balance, 1 ether, "escape hatch must return all ETH to the owner");
    }

    function test_account_ownerFullAuthority() public {
        vm.prank(principalA);
        MandateAccount acct = new MandateAccount(principalA);
        usdc.mint(address(acct), 500e6);

        vm.prank(principalA);
        acct.execute(address(usdc), 0, abi.encodeCall(MockERC20.transfer, (stranger, 200e6)));
        assertEq(usdc.balanceOf(stranger), 200e6, "owner must be able to execute arbitrary calls");
    }
}

/// @dev Read-only verifier that accepts exactly one expected 5-tuple of
/// public inputs; used to assert the contract-side binding byte for byte.
/// (Must stay `view`: the auction calls it through a view interface.)
contract StrictVerifier is IMandateVerifier {
    bytes32[5] public expected;

    function setExpected(bytes32[5] calldata e) external {
        expected = e;
    }

    function verify(bytes calldata, bytes32[] calldata publicInputs) external view returns (bool) {
        if (publicInputs.length != 5) return false;
        for (uint256 i = 0; i < 5; i++) {
            if (publicInputs[i] != expected[i]) return false;
        }
        return true;
    }
}
