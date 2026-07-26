// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IMandateVerifier} from "./interfaces/IMandateVerifier.sol";
import {MandateRegistry} from "./MandateRegistry.sol";

/// @notice Proof-gated frequent batch auction with uniform-price clearing.
///
/// Lifecycle per epoch (driven by the sequencer):
///   Commit  — agents submit (orderCommitment, complianceProof). The proof
///             is verified against public inputs BOUND BY THIS CONTRACT
///             (registered policy commitment, current state root, current
///             epoch, current breaker bit). An invalid proof can never put
///             an order into the batch.
///   Reveal  — the sequencer reveals plaintext orders for the committed
///             set (threshold decryption simulated by commit–reveal).
///   Clear   — uniform clearing price computed ON-CHAIN: the price that
///             maximises executed volume; midpoint of the tie interval
///             when several prices clear the same volume. Fills are
///             emitted, reputation counters recorded, per-agent state
///             roots updated (sequencer-computed Poseidon2 roots; fraud
///             proofs deferred), epoch advances.
contract BatchAuction {
    // ── roles & wiring ──
    address public immutable sequencer;
    address public immutable owner; // breaker oracle role in the MVP
    MandateRegistry public immutable registry;
    IMandateVerifier public immutable verifier;

    // ── epoch state machine ──
    enum Phase {
        Commit,
        Reveal
    }

    uint64 public currentEpoch = 1;
    Phase public phase = Phase.Commit;
    bool public breaker; // circuit-breaker bit, a public input of every proof

    // ── per-agent anchored portfolio state root ──
    mapping(bytes32 agentId => bytes32) public stateRootOf;
    mapping(bytes32 agentId => bool) public stateInitialized;

    // ── batch data ──
    struct Commitment {
        bytes32 agentId;
        bytes32 orderCommitment;
    }

    struct RevealedOrder {
        bytes32 agentId;
        bytes32 orderCommitment;
        uint256 market;
        uint8 side; // 0 = buy, 1 = sell
        uint32 size;
        uint32 limitPrice;
    }

    Commitment[] internal _commitments; // current epoch's proof-gated set
    RevealedOrder[] internal _reveals;
    mapping(uint64 epoch => mapping(bytes32 orderCommitment => bool)) public committedIn;
    mapping(uint64 epoch => mapping(bytes32 orderCommitment => bool)) public revealedIn;

    // ── events ──
    event OrderCommitted(uint64 indexed epoch, bytes32 indexed agentId, bytes32 orderCommitment);
    event EpochClosed(uint64 indexed epoch, uint256 commitments);
    event OrderRevealed(uint64 indexed epoch, bytes32 indexed agentId, bytes32 orderCommitment);
    event EpochCleared(uint64 indexed epoch, uint256 market, uint32 clearingPrice, uint64 executedVolume);
    event OrderFilled(
        uint64 indexed epoch, bytes32 indexed agentId, bytes32 orderCommitment, uint8 side, uint32 filled, uint32 price
    );
    event StateRootUpdated(bytes32 indexed agentId, uint64 indexed epoch, bytes32 newRoot);
    event BreakerSet(bool value);

    modifier onlySequencer() {
        require(msg.sender == sequencer, "BatchAuction: caller is not the sequencer");
        _;
    }

    constructor(MandateRegistry registry_, IMandateVerifier verifier_, address sequencer_) {
        registry = registry_;
        verifier = verifier_;
        sequencer = sequencer_;
        owner = msg.sender;
    }

    // ── breaker oracle (owner-signed bit in the MVP) ──
    function setBreaker(bool v) external {
        require(msg.sender == owner, "BatchAuction: only owner may set breaker");
        breaker = v;
        emit BreakerSet(v);
    }

    /// @notice Anchor an agent's initial (empty-portfolio) state root.
    /// Computed off-chain by the sequencer; may only ever be set once —
    /// after that, roots move exclusively through settlement.
    function initAgentState(bytes32 agentId, bytes32 initialRoot) external onlySequencer {
        require(!stateInitialized[agentId], "BatchAuction: agent state already initialized");
        stateInitialized[agentId] = true;
        stateRootOf[agentId] = initialRoot;
        emit StateRootUpdated(agentId, 0, initialRoot);
    }

    /// @notice Submit a proof-gated order commitment into the current batch.
    /// @dev Public-input binding is done HERE, not trusted from calldata:
    ///   [0] policy commitment — read from the registry
    ///   [1] state root        — read from this contract
    ///   [2] order commitment  — the commitment being entered
    ///   [3] epoch             — current epoch
    ///   [4] breaker           — current breaker bit
    function submitOrder(bytes32 agentId, bytes32 orderCommitment, bytes calldata proof) external {
        require(phase == Phase.Commit, "BatchAuction: not in commit phase");
        require(registry.isActive(agentId), "BatchAuction: agent unknown or revoked");
        require(msg.sender == registry.sessionKeyOf(agentId), "BatchAuction: caller is not the agent's session key");
        require(stateInitialized[agentId], "BatchAuction: agent state not initialized");
        require(!committedIn[currentEpoch][orderCommitment], "BatchAuction: order commitment already submitted (replay)");

        bytes32[] memory publicInputs = new bytes32[](5);
        publicInputs[0] = registry.policyCommitmentOf(agentId);
        publicInputs[1] = stateRootOf[agentId];
        publicInputs[2] = orderCommitment;
        publicInputs[3] = bytes32(uint256(currentEpoch));
        publicInputs[4] = bytes32(uint256(breaker ? 1 : 0));

        require(verifier.verify(proof, publicInputs), "BatchAuction: invalid compliance proof");

        committedIn[currentEpoch][orderCommitment] = true;
        _commitments.push(Commitment({agentId: agentId, orderCommitment: orderCommitment}));
        emit OrderCommitted(currentEpoch, agentId, orderCommitment);
    }

    /// @notice Close the commit window for the current epoch.
    function closeEpoch() external onlySequencer {
        require(phase == Phase.Commit, "BatchAuction: not in commit phase");
        phase = Phase.Reveal;
        emit EpochClosed(currentEpoch, _commitments.length);
    }

    /// @notice Sequencer-driven reveal (simulated threshold decryption).
    /// Every revealed order must correspond to a proof-gated commitment of
    /// this epoch. The plaintext↔commitment opening (Poseidon2) is checked
    /// off-chain by the sequencer in the MVP; on-chain Poseidon2 opening
    /// or threshold-IBE decryption replaces this in the production design.
    function revealOrders(RevealedOrder[] calldata orders) external onlySequencer {
        require(phase == Phase.Reveal, "BatchAuction: not in reveal phase");
        for (uint256 i = 0; i < orders.length; i++) {
            RevealedOrder calldata o = orders[i];
            require(committedIn[currentEpoch][o.orderCommitment], "BatchAuction: reveal has no matching proof-gated commitment");
            require(!revealedIn[currentEpoch][o.orderCommitment], "BatchAuction: order already revealed");
            require(o.side <= 1, "BatchAuction: invalid side");
            revealedIn[currentEpoch][o.orderCommitment] = true;
            _reveals.push(o);
            emit OrderRevealed(currentEpoch, o.agentId, o.orderCommitment);
        }
    }

    /// @notice Compute the uniform clearing price on-chain, emit fills,
    /// record reputation, update per-agent state roots, advance the epoch.
    /// @param agentIds agents whose portfolio roots change this epoch
    /// @param newRoots sequencer-computed Poseidon2 roots after fills
    function clearEpoch(bytes32[] calldata agentIds, bytes32[] calldata newRoots) external onlySequencer {
        require(phase == Phase.Reveal, "BatchAuction: not in reveal phase");
        require(agentIds.length == newRoots.length, "BatchAuction: root array length mismatch");

        (uint32 pStar, uint64 execVol, uint256 market) = _computeClearing();

        if (execVol > 0) {
            _emitFills(pStar, execVol);
        }
        emit EpochCleared(currentEpoch, market, pStar, execVol);

        for (uint256 i = 0; i < agentIds.length; i++) {
            require(stateInitialized[agentIds[i]], "BatchAuction: cannot update uninitialized agent state");
            stateRootOf[agentIds[i]] = newRoots[i];
            emit StateRootUpdated(agentIds[i], currentEpoch, newRoots[i]);
        }

        delete _commitments;
        delete _reveals;
        currentEpoch += 1;
        phase = Phase.Commit;
    }

    // ── clearing math ─────────────────────────────────────────────────

    /// @dev Uniform price: the price maximising executed volume
    /// min(buyVolume(p), sellVolume(p)). Candidates are the revealed limit
    /// prices. If a contiguous set of candidate prices ties on max volume,
    /// the midpoint of the tie interval is chosen (standard call auction).
    function _computeClearing() internal view returns (uint32 pStar, uint64 execVol, uint256 market) {
        uint256 n = _reveals.length;
        if (n == 0) return (0, 0, 0);
        market = _reveals[0].market;

        uint64 bestVol = 0;
        uint32 tieLo = 0;
        uint32 tieHi = 0;

        for (uint256 i = 0; i < n; i++) {
            if (_reveals[i].market != market) continue; // one market per MVP batch
            uint32 p = _reveals[i].limitPrice;
            uint64 buyVol = 0;
            uint64 sellVol = 0;
            for (uint256 j = 0; j < n; j++) {
                RevealedOrder storage o = _reveals[j];
                if (o.market != market) continue;
                if (o.side == 0 && o.limitPrice >= p) buyVol += o.size;
                if (o.side == 1 && o.limitPrice <= p) sellVol += o.size;
            }
            uint64 vol = buyVol < sellVol ? buyVol : sellVol;
            if (vol > bestVol) {
                bestVol = vol;
                tieLo = p;
                tieHi = p;
            } else if (vol == bestVol && vol > 0) {
                if (p < tieLo) tieLo = p;
                if (p > tieHi) tieHi = p;
            }
        }
        if (bestVol == 0) return (0, 0, market);
        return ((tieLo + tieHi) / 2, bestVol, market);
    }

    /// @dev Pro-rata fills on the heavier side at the uniform price;
    /// integer-division dust stays unfilled. Reputation recorded per agent.
    function _emitFills(uint32 pStar, uint64 execVol) internal {
        uint256 n = _reveals.length;
        uint256 market = _reveals[0].market;

        uint64 buyVol = 0;
        uint64 sellVol = 0;
        for (uint256 i = 0; i < n; i++) {
            RevealedOrder storage o = _reveals[i];
            if (o.market != market) continue;
            if (o.side == 0 && o.limitPrice >= pStar) buyVol += o.size;
            if (o.side == 1 && o.limitPrice <= pStar) sellVol += o.size;
        }

        for (uint256 i = 0; i < n; i++) {
            if (_reveals[i].market != market) continue;
            _fillOne(_reveals[i], pStar, execVol, _reveals[i].side == 0 ? buyVol : sellVol);
        }
    }

    function _fillOne(RevealedOrder storage o, uint32 pStar, uint64 execVol, uint64 sideVol) internal {
        bool executable = o.side == 0 ? o.limitPrice >= pStar : o.limitPrice <= pStar;
        if (!executable || sideVol == 0) return;
        uint32 filled = uint32((uint64(o.size) * execVol) / sideVol);
        if (filled == 0) return;
        emit OrderFilled(currentEpoch, o.agentId, o.orderCommitment, o.side, filled, pStar);
        registry.recordClearing(o.agentId, currentEpoch, 1, uint128(filled) * uint128(pStar));
    }

    // ── views for the sequencer / UI ──
    function commitmentCount() external view returns (uint256) {
        return _commitments.length;
    }

    function revealCount() external view returns (uint256) {
        return _reveals.length;
    }

    function previewClearing() external view returns (uint32 pStar, uint64 execVol, uint256 market) {
        return _computeClearing();
    }
}
