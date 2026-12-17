// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBNFTFactory.sol";
import "../PBCollection.sol";

/**
 * @title ToggleableNFTCreator
 * @notice TEST HELPER ONLY — not part of the LaunchPad. Creates a
 *         collection through the NFT factory, becoming its on-chain
 *         creator, with a receive() that can be toggled on and off.
 *
 *         It restates the W0 bricking proof for the NFT lane: while this
 *         creator REJECTS plain ETH, public mints of its drop must still
 *         succeed (proceeds are pull-based — nothing is pushed during a
 *         mint), its claim must revert with the accrual left intact, and
 *         once it accepts ETH the same claim must pay out in full. Fees
 *         can never be lost or held hostage by a broken receiver.
 */
contract ToggleableNFTCreator {
    bool public acceptsEth;

    function setAcceptsEth(bool value) external {
        acceptsEth = value;
    }

    function createCollection(
        PBNFTFactory factory,
        PBCollection.InitParams calldata params
    ) external returns (address) {
        return factory.createCollection(params);
    }

    function claim(PBCollection collection) external {
        collection.claimCreatorProceeds();
    }

    receive() external payable {
        require(acceptsEth, "ToggleableNFTCreator: rejecting ETH");
    }
}
