// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title PBBatchSend
 * @notice PoorBoyAI's own batch sender: ONE transaction executes a list of
 *         (token, recipient, amount) legs — many different tokens to one
 *         recipient, one token to many recipients, or fully mixed.
 *         `token == address(0)` is a native-ETH leg funded by msg.value.
 *
 *         Safety shape (deliberate):
 *         - ALL-OR-NOTHING: any failing leg reverts the whole batch. A
 *           partial batch that silently skips legs is a money bug.
 *         - NO CUSTODY: ERC-20 legs move by transferFrom directly from the
 *           caller to each recipient; the contract never holds tokens.
 *           ETH legs are forwarded in the same transaction and msg.value
 *           must equal the ETH-leg total EXACTLY, so no ETH remainder can
 *           ever sit in the contract. No owner, no admin, no sweep, and
 *           no receive()/fallback — stray ETH transfers revert.
 *         - FAIL-LOUD INPUTS: empty batch, oversized batch, zero
 *           recipient, recipient == this contract (would strand funds),
 *           and zero-amount legs all revert.
 *         - Token return values are checked: a token that returns false
 *           (instead of reverting) fails the batch like any other error.
 *         - Hand-rolled reentrancy guard; the only external calls are
 *           the leg transfers themselves.
 *
 *         Known limitation: fee-on-transfer tokens deliver net of their
 *         fee (standard send-tool semantics). PB's own tokens charge no
 *         transfer fee.
 */
contract PBBatchSend {
    struct Leg {
        address token; // address(0) = native ETH leg
        address to;
        uint256 amount;
    }

    uint256 public constant MAX_LEGS = 200;

    // ─── Events ─────────────────────────────────────────────────────────
    event LegExecuted(
        uint256 indexed index,
        address indexed token,
        address indexed from,
        address to,
        uint256 amount
    );
    event BatchExecuted(address indexed sender, uint256 legCount, uint256 ethTotal);

    // ─── Reentrancy guard (hand-rolled, tree style) ─────────────────────
    uint256 private _status = 1;

    modifier nonReentrant() {
        require(_status == 1, "PBBatchSend: reentrant call");
        _status = 2;
        _;
        _status = 1;
    }

    /**
     * @notice Execute a batch of sends in one transaction.
     * @param legs The sends to execute. token == address(0) marks a
     *             native-ETH leg; the sum of ETH legs must equal
     *             msg.value exactly.
     */
    function batchSend(Leg[] calldata legs) external payable nonReentrant {
        uint256 count = legs.length;
        require(count > 0, "PBBatchSend: empty batch");
        require(count <= MAX_LEGS, "PBBatchSend: batch too large");

        // Pass 1 — validate every leg and total the ETH legs BEFORE any
        // external call is made.
        uint256 ethTotal = 0;
        for (uint256 i = 0; i < count; i++) {
            Leg calldata leg = legs[i];
            require(leg.to != address(0), "PBBatchSend: zero recipient");
            require(leg.to != address(this), "PBBatchSend: recipient is this contract");
            require(leg.amount > 0, "PBBatchSend: zero amount");
            if (leg.token == address(0)) {
                ethTotal += leg.amount;
            }
        }
        require(msg.value == ethTotal, "PBBatchSend: ETH total mismatch");

        // Pass 2 — execute. Any failure reverts the entire batch.
        for (uint256 i = 0; i < count; i++) {
            Leg calldata leg = legs[i];
            if (leg.token == address(0)) {
                (bool ok, ) = leg.to.call{ value: leg.amount }("");
                require(ok, "PBBatchSend: ETH leg failed");
            } else {
                _transferFrom(leg.token, msg.sender, leg.to, leg.amount);
            }
            emit LegExecuted(i, leg.token, msg.sender, leg.to, leg.amount);
        }

        emit BatchExecuted(msg.sender, count, ethTotal);
    }

    /// @dev transferFrom that also honors tokens returning false or
    ///      returning nothing (USDT-style) — success requires the call to
    ///      succeed AND the returndata to be empty or decode to true.
    function _transferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, amount)
        );
        require(
            ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool)))),
            "PBBatchSend: transfer failed"
        );
    }
}
