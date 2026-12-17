// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBTokenFactory.sol";
import "../PBPresaleFactory.sol";
import "../PBPresale.sol";

/**
 * @title ToggleablePresaleCreator
 * @notice TEST HELPER ONLY — not part of the LaunchPad. Runs a whole
 *         presale as its on-chain creator (create → deploy clone) with a
 *         receive() that can be toggled on and off.
 *
 *         It restates the house bricking proof for the presale lane:
 *         while this creator REJECTS plain ETH, its presale must still
 *         run end-to-end (contributions, finalize, claims, release —
 *         nothing anywhere pushes ETH to the creator), its raise claim
 *         must revert with the accrual left intact, and once it accepts
 *         ETH the same claim must pay out in full. The raise can never
 *         be lost or held hostage by a broken receiver.
 */
contract ToggleablePresaleCreator {
    bool public acceptsEth;

    function setAcceptsEth(bool value) external {
        acceptsEth = value;
    }

    function createWithPresale(
        PBTokenFactory factory,
        uint256 allocation,
        bytes32 configHash
    ) external returns (address) {
        return factory.createTokenWithPresale(
            "Toggleable Presale",
            "TGLP",
            "toggleable presale creator probe",
            "",
            "",
            "",
            "",
            allocation,
            configHash
        );
    }

    function deployPresale(
        PBPresaleFactory presaleFactory,
        PBPresale.InitParams calldata params,
        uint256 feeBps
    ) external returns (address) {
        return presaleFactory.deployPresale(params, feeBps);
    }

    function cancel(PBPresale clone) external {
        clone.cancel();
    }

    function claimRaise(PBPresale clone) external {
        clone.claimCreatorRaise();
    }

    receive() external payable {
        require(acceptsEth, "ToggleablePresaleCreator: rejecting ETH");
    }
}
