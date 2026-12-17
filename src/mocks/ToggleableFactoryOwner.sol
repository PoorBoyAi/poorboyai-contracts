// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBTokenFactory.sol";

/**
 * @title ToggleableFactoryOwner
 * @notice TEST HELPER ONLY — not part of the LaunchPad. A contract that
 *         can own the token factory, with a receive() that can be
 *         toggled on and off.
 *
 *         It proves the launch-fee claim is fail-safe for the owner the
 *         same way ToggleableNFTCreator proves it for NFT creators:
 *         while this owner REJECTS plain ETH, claimLaunchFees() must
 *         revert with the accrual left fully intact, and once it
 *         accepts ETH the same claim must pay out in full. Accrued
 *         launch fees can never be lost or held hostage by a broken
 *         receiver.
 */
contract ToggleableFactoryOwner {
    bool public acceptsEth;

    function setAcceptsEth(bool value) external {
        acceptsEth = value;
    }

    function claimLaunchFees(PBTokenFactory factory) external {
        factory.claimLaunchFees();
    }

    function setLaunchFeeWei(PBTokenFactory factory, uint256 feeWei) external {
        factory.setLaunchFeeWei(feeWei);
    }

    receive() external payable {
        require(acceptsEth, "ToggleableFactoryOwner: rejecting ETH");
    }
}
