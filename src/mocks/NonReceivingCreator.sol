// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBTokenFactory.sol";

/**
 * @title NonReceivingCreator
 * @notice TEST HELPER ONLY — not part of the LaunchPad. Creates a token
 *         through the factory, becoming its on-chain creator, while being
 *         unable to receive plain ETH transfers: this contract deliberately
 *         has NO receive() and NO fallback, so any bare ETH send to it
 *         fails. Under the original push-based creator fees, every buy/sell
 *         of its token reverted; under pull-based fees, trades succeed and
 *         the fees simply accrue in the factory.
 */
contract NonReceivingCreator {
    function createToken(PBTokenFactory factory, string calldata name, string calldata symbol)
        external
        returns (address)
    {
        return factory.createToken(name, symbol, "non-receiving creator probe", "", "", "", "");
    }

    function claim(PBTokenFactory factory, address tokenAddress) external {
        factory.claimCreatorFees(tokenAddress);
    }
}
