// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MockPresaleClone
 * @notice TEST HELPER ONLY — a stand-in for a PBPresale clone exposing
 *         exactly the IPBPresaleClone surface (token / creator /
 *         configHash / allocation) with freely settable values, so the
 *         token factory's registration checks — including the
 *         PB-REV-2026-001-H-01 allocation binding — can be exercised
 *         directly without deploying a real clone.
 */
contract MockPresaleClone {
    address public token;
    address public creator;
    bytes32 public configHash;
    uint256 public allocation;

    function setTerms(
        address _token,
        address _creator,
        bytes32 _configHash,
        uint256 _allocation
    ) external {
        token = _token;
        creator = _creator;
        configHash = _configHash;
        allocation = _allocation;
    }
}
