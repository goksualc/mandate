// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Registry of agent identities, session keys, policy commitments,
/// revocation status and reputation counters.
///
/// Reputation counters are the MVP stand-in for the folding-based
/// reputation credential: they carry the same semantics (verified epochs,
/// cleared orders/volume, violations — 0 by construction) but are plain
/// on-chain counters instead of a constant-size IVC proof.
contract MandateRegistry {
    struct Agent {
        address principal; // owner of the funds / mandate account
        address sessionKey; // narrow, revocable trading authority
        bytes32 policyCommitment; // Poseidon2 commitment to mandate params
        bool revoked;
        uint64 registeredAt;
        // ── reputation counters (folding simulated) ──
        uint64 epochsParticipated;
        uint64 ordersCleared;
        uint64 violations; // structurally always 0: violating orders are unprovable
        uint128 volumeCleared; // cleared notional accumulator
    }

    address public immutable deployer;
    address public auction; // only the auction may write reputation

    mapping(bytes32 agentId => Agent) public agents;

    event AgentRegistered(bytes32 indexed agentId, address indexed principal, address sessionKey, bytes32 policyCommitment);
    event AgentRevoked(bytes32 indexed agentId);
    event PolicyRotated(bytes32 indexed agentId, bytes32 newPolicyCommitment);
    event ReputationRecorded(bytes32 indexed agentId, uint64 epoch, uint64 orders, uint128 volume);

    modifier onlyPrincipal(bytes32 agentId) {
        require(agents[agentId].principal == msg.sender, "MandateRegistry: caller is not the agent's principal");
        _;
    }

    constructor() {
        deployer = msg.sender;
    }

    /// @dev one-shot wiring; auction is set at deployment time.
    function setAuction(address auction_) external {
        require(msg.sender == deployer, "MandateRegistry: only deployer may set auction");
        require(auction == address(0), "MandateRegistry: auction already set");
        auction = auction_;
    }

    /// @param agentId Poseidon2(pk_agent, salt) — computed off-chain.
    function register(bytes32 agentId, address sessionKey, bytes32 policyCommitment) external {
        require(agents[agentId].principal == address(0), "MandateRegistry: agentId already registered");
        require(sessionKey != address(0), "MandateRegistry: zero session key");
        agents[agentId] = Agent({
            principal: msg.sender,
            sessionKey: sessionKey,
            policyCommitment: policyCommitment,
            revoked: false,
            registeredAt: uint64(block.timestamp),
            epochsParticipated: 0,
            ordersCleared: 0,
            violations: 0,
            volumeCleared: 0
        });
        emit AgentRegistered(agentId, msg.sender, sessionKey, policyCommitment);
    }

    /// @notice Instant revocation: the principal's kill switch.
    function revoke(bytes32 agentId) external onlyPrincipal(agentId) {
        agents[agentId].revoked = true;
        emit AgentRevoked(agentId);
    }

    function rotatePolicy(bytes32 agentId, bytes32 newPolicyCommitment) external onlyPrincipal(agentId) {
        agents[agentId].policyCommitment = newPolicyCommitment;
        emit PolicyRotated(agentId, newPolicyCommitment);
    }

    /// @notice Reputation write path — auction only.
    function recordClearing(bytes32 agentId, uint64 epoch, uint64 orders, uint128 volume) external {
        require(msg.sender == auction, "MandateRegistry: only the auction may record reputation");
        Agent storage a = agents[agentId];
        a.epochsParticipated += 1;
        a.ordersCleared += orders;
        a.volumeCleared += volume;
        emit ReputationRecorded(agentId, epoch, orders, volume);
    }

    // ── views ──
    function isActive(bytes32 agentId) external view returns (bool) {
        Agent storage a = agents[agentId];
        return a.principal != address(0) && !a.revoked;
    }

    function sessionKeyOf(bytes32 agentId) external view returns (address) {
        return agents[agentId].sessionKey;
    }

    function policyCommitmentOf(bytes32 agentId) external view returns (bytes32) {
        return agents[agentId].policyCommitment;
    }
}
