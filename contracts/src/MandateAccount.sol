// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// @notice The principal's vault. Minimal 4337-flavoured account:
///   • the OWNER (principal) has full authority — arbitrary execution,
///     withdrawal, and an unconditional escape hatch;
///   • the SESSION KEY has ZERO authority over funds — by construction,
///     no function of this contract is callable by it. Its only power in
///     the system is submitting proof-gated orders to the BatchAuction,
///     and the auction never holds custody.
///
/// The escape hatch depends on nothing: not the agent, not the sequencer,
/// not a proof, not the auction being live. One owner transaction, funds out.
contract MandateAccount {
    address public immutable owner;

    event Executed(address indexed target, uint256 value, bytes data);
    event EscapeHatch(address indexed token, uint256 amount);

    error NotOwner();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_) {
        owner = owner_;
    }

    receive() external payable {}

    /// @notice Full authority for the owner.
    function execute(address target, uint256 value, bytes calldata data)
        external
        onlyOwner
        returns (bytes memory result)
    {
        bool ok;
        (ok, result) = target.call{value: value}(data);
        require(ok, "MandateAccount: call failed");
        emit Executed(target, value, data);
    }

    /// @notice Always-available exit: sweep an ERC-20 (or ETH with
    /// token = address(0)) to the owner. No external dependency exists on
    /// this code path — it can run when every other system component is dead.
    function escapeHatch(address token) external onlyOwner {
        if (token == address(0)) {
            uint256 bal = address(this).balance;
            (bool ok,) = owner.call{value: bal}("");
            require(ok, "MandateAccount: ETH sweep failed");
            emit EscapeHatch(address(0), bal);
        } else {
            uint256 bal = IERC20Minimal(token).balanceOf(address(this));
            require(IERC20Minimal(token).transfer(owner, bal), "MandateAccount: token sweep failed");
            emit EscapeHatch(token, bal);
        }
    }
}
