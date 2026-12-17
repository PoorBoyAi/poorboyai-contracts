// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBPresale.sol";

/**
 * @title ReentrantViewFactory
 * @notice TEST HELPER ONLY — a hostile stand-in for PBTokenFactory,
 *         wired into a real PBPresaleFactory as its "token factory".
 *         PBPresale.initialize() reads VIRTUAL_ETH() / INITIAL_SUPPLY()
 *         from the token factory for its price-band check — an external
 *         call in the middle of initialization. This mock's
 *         VIRTUAL_ETH() tries to REENTER initialize() on the clone that
 *         is calling it (msg.sender) and records whether the reentry
 *         succeeded.
 *
 *         In a correct PBPresale the reentry always fails: initialize()
 *         sets `initialized` and arms the reentrancy lock BEFORE any
 *         external call (the NFT lane N0 lesson — declaration
 *         initializers never run for clones, so the lock must be armed
 *         on the init path itself).
 */
contract ReentrantViewFactory {
    address public configuredCreator;
    bool public attackDone;
    bool public initializeReentrySucceeded;
    bool public finalizeReentrySucceeded;
    // Raw revert data from the finalize attempt. The test asserts this
    // is the guard's "reentrant call" error — i.e. the LOCK is what
    // blocks mid-init reentry, not incidental zeroed state (on the old
    // unlocked init the same attempt reverted with empty data, from the
    // empty-code check on the clone's still-zero tokenFactory).
    bytes public finalizeRevertData;

    function setCreator(address creator) external {
        configuredCreator = creator;
    }

    // ─── The getters PBPresale.initialize reads ─────────────────────────
    function VIRTUAL_ETH() external returns (uint256) {
        if (!attackDone) {
            attackDone = true;
            // msg.sender is the half-initialized clone. Try to seize its
            // initialization with attacker-chosen terms.
            PBPresale.InitParams memory evil;
            evil.token = address(0xBEEF);
            evil.creator = address(this);
            evil.allocation = 10_000_000 * 10 ** 18;
            evil.priceWeiPerToken = 1;
            evil.softCapWei = 0.05 ether;
            evil.minContributionWei = 0.001 ether;
            evil.maxContributionWei = 1 ether;
            evil.whitelistRoot = bytes32(0);
            evil.startTime = uint64(block.timestamp + 2 hours);
            evil.endTime = uint64(block.timestamp + 26 hours);
            try PBPresale(msg.sender).initialize(evil, 0, address(this)) {
                initializeReentrySucceeded = true;
            } catch {}
            // F8: also try to finalize the half-initialized clone. With
            // the lock armed during init this must revert on the guard.
            // On the old unlocked init the attempt ALSO failed, but only
            // incidentally — empty revert data, killed by the empty-code
            // check on the clone's still-zero tokenFactory (measured).
            // The lock is what now blocks it, on purpose.
            // Low-level call so the revert data is captured: the test
            // asserts the guard's error, proving the lock blocks it.
            (bool finOk, bytes memory finRet) = address(msg.sender).call(
                abi.encodeWithSignature("finalize()")
            );
            if (finOk) {
                finalizeReentrySucceeded = true;
            } else {
                finalizeRevertData = finRet;
            }
        }
        return 1_073_000_000_000_000_000; // the real VIRTUAL_ETH
    }

    function INITIAL_SUPPLY() external pure returns (uint256) {
        return 1_000_000_000 * 10 ** 18;
    }

    // ─── The rest of the PBPresaleFactory-facing surface ───────────────
    function tokenCreator(address) external view returns (address) {
        return configuredCreator;
    }

    // The test commits the real hash (computed from the same params the
    // clone will initialize with), so the factory's pre-registration
    // hash check passes exactly as against a real token factory (F9).
    mapping(address => bytes32) public committedHash;

    function setCommittedHash(address token, bytes32 hash) external {
        committedHash[token] = hash;
    }

    function presaleConfigHashOf(address token) external view returns (bytes32) {
        return committedHash[token];
    }

    // The H-01 defense-in-depth check in deployPresale reads the
    // recorded tranche from the token factory; the evil view vouches
    // for whatever allocation the test commits here.
    mapping(address => uint256) public committedAllocation;

    function setCommittedAllocation(address token, uint256 allocation) external {
        committedAllocation[token] = allocation;
    }

    function presaleReservedOf(address token) external view returns (uint256) {
        return committedAllocation[token];
    }

    function registerPresale(address, address) external {}

    function isGraduated(address) external pure returns (bool) {
        return false;
    }

    function claimPresaleTokens(address, address, uint256) external {}

    function returnUnsoldToCurve(address, uint256) external {}
}
