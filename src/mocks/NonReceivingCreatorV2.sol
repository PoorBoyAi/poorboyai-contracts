// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBTokenFactoryV2.sol";

/**
 * @title NonReceivingCreatorV2
 * @notice TEST HELPER ONLY — not part of the LaunchPad. Creates a token
 *         through PBTokenFactoryV2, becoming its on-chain creator, while
 *         being unable to receive plain ETH transfers (no receive(), no
 *         fallback). Proves the v2 fail-safe: graduation completes and
 *         the payout accrues pull-based even when the creator can never
 *         be pushed ETH.
 */
contract NonReceivingCreatorV2 {
    function createToken(PBTokenFactoryV2 factory, string calldata name, string calldata symbol)
        external
        returns (address)
    {
        return factory.createToken(name, symbol, "non-receiving creator probe v2", "", "", "", "");
    }

    function claimPayout(PBTokenFactoryV2 factory, address tokenAddress) external {
        factory.claimGraduationPayout(tokenAddress);
    }

    function claimFees(PBTokenFactoryV2 factory, address tokenAddress) external {
        factory.claimCreatorFees(tokenAddress);
    }
}
