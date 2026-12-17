// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../PBTokenFactory.sol";
import "../PBPresaleFactory.sol";
import "../PBPresale.sol";

/**
 * @title PresaleAttackerWallet
 * @notice TEST HELPER ONLY — a hostile wallet for the presale reentrancy
 *         suite. It can act as buyer (contribute / refund / claim) and
 *         as creator (create + deploy + claim raise). Whenever it
 *         RECEIVES ETH from the armed target clone, its receive() tries
 *         to reenter every ETH- or token-moving clone function and
 *         records whether any attempt succeeded — in a correct clone,
 *         none ever do (the PBPresale nonReentrant lock), and the
 *         legitimate outer call completes exactly once.
 */
contract PresaleAttackerWallet {
    address public attackTarget;
    bool public attackArmed;
    bool public attackDone;
    // Reentry scoreboard — every one of these must stay false.
    bool public reenteredRefund;
    bool public reenteredClaim;
    bool public reenteredClaimRaise;
    bool public reenteredFinalize;

    function arm(address target) external {
        attackTarget = target;
        attackArmed = true;
        attackDone = false;
    }

    function disarm() external {
        attackArmed = false;
    }

    // ─── Buyer surface ──────────────────────────────────────────────────
    function contributeTo(PBPresale clone, bytes32[] calldata proof)
        external
        payable
    {
        clone.contribute{value: msg.value}(proof);
    }

    function refundFrom(PBPresale clone) external {
        clone.refund();
    }

    function claimFrom(PBPresale clone) external {
        clone.claim();
    }

    // ─── Creator surface ────────────────────────────────────────────────
    function createWithPresale(
        PBTokenFactory factory,
        uint256 allocation,
        bytes32 configHash
    ) external returns (address) {
        return factory.createTokenWithPresale(
            "Attacker Presale",
            "ATKP",
            "reentrancy probe token",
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

    function claimRaiseFrom(PBPresale clone) external {
        clone.claimCreatorRaise();
    }

    // ─── The attack: fire on inbound ETH from the target clone ─────────
    receive() external payable {
        if (!attackArmed || attackDone || msg.sender != attackTarget) return;
        attackDone = true;
        PBPresale clone = PBPresale(payable(msg.sender));
        try clone.refund() {
            reenteredRefund = true;
        } catch {}
        try clone.claim() {
            reenteredClaim = true;
        } catch {}
        try clone.claimCreatorRaise() {
            reenteredClaimRaise = true;
        } catch {}
        try clone.finalize() {
            reenteredFinalize = true;
        } catch {}
    }
}
