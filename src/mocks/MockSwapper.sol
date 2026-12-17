// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST-ONLY helper (fork tests): swaps against a Uniswap V3 pool
/// directly via pool.swap, implementing the swap callback from its own
/// balances. Lets fork tests accrue real pool swap fees without depending
/// on a remembered router address. Never used by production code.
interface IPoolSwap {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

interface IERC20M {
    function transfer(address to, uint256 amount) external returns (bool);
}

contract MockSwapper {
    address public immutable pool;
    address public immutable token0;
    address public immutable token1;

    constructor(address _pool, address _token0, address _token1) {
        pool = _pool;
        token0 = _token0;
        token1 = _token1;
    }

    /// @dev amountSpecified > 0 means exact input. Caller funds this
    /// contract with the input token first.
    function swap(
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96
    ) external returns (int256 amount0, int256 amount1) {
        (amount0, amount1) = IPoolSwap(pool).swap(
            address(this),
            zeroForOne,
            amountSpecified,
            sqrtPriceLimitX96,
            ""
        );
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        require(msg.sender == pool, "MockSwapper: not pool");
        if (amount0Delta > 0) IERC20M(token0).transfer(pool, uint256(amount0Delta));
        if (amount1Delta > 0) IERC20M(token1).transfer(pool, uint256(amount1Delta));
    }
}
