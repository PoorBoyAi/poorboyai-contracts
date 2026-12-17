// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IMockPullERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/**
 * @title MockPositionManagerV2
 * @notice TEST HELPER ONLY — not part of the LaunchPad. A minimal stand-in
 *         for Uniswap V3's NonfungiblePositionManager, just enough for
 *         PBTokenFactoryV2 graduation tests: pool create/initialize
 *         (records the price, returns a deterministic pool address),
 *         mint (pulls the two assets from the caller, enforces the
 *         amountMin slippage floor like the real manager, safe-mints the
 *         position NFT with the receiver check), and NFT transferFrom /
 *         ownerOf.
 *
 *         `consumptionBps` is a test knob: the share of each desired
 *         amount the mint actually places (default 100%). Lower it to
 *         exercise the factory's dust accounting and slippage floor.
 */
contract MockPositionManagerV2 {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    uint256 public consumptionBps = 10_000;
    uint256 public nextId = 1;
    uint256 public mintCount;

    mapping(uint256 => address) public ownerOf;
    mapping(bytes32 => address) public pools;

    address public lastPool;
    uint160 public lastSqrtPriceX96;
    address public lastToken0;
    address public lastToken1;
    uint24 public lastFee;

    struct LastMint {
        address token0;
        address token1;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Used;
        uint256 amount1Used;
        address recipient;
    }
    LastMint public lastMint;

    function setConsumptionBps(uint256 bps) external {
        require(bps <= 10_000, "MockPM: bps over 100%");
        consumptionBps = bps;
    }

    function createAndInitializePoolIfNecessary(
        address token0,
        address token1,
        uint24 fee,
        uint160 sqrtPriceX96
    ) external payable returns (address pool) {
        bytes32 key = keccak256(abi.encode(token0, token1, fee));
        pool = pools[key];
        if (pool == address(0)) {
            pool = address(
                uint160(uint256(keccak256(abi.encode(token0, token1, fee, address(this)))))
            );
            pools[key] = pool;
        }
        lastPool = pool;
        lastSqrtPriceX96 = sqrtPriceX96;
        lastToken0 = token0;
        lastToken1 = token1;
        lastFee = fee;
    }

    function mint(MintParams calldata p)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        amount0 = (p.amount0Desired * consumptionBps) / 10_000;
        amount1 = (p.amount1Desired * consumptionBps) / 10_000;
        require(
            amount0 >= p.amount0Min && amount1 >= p.amount1Min,
            "MockPM: price slippage too high"
        );
        require(
            IMockPullERC20(p.token0).transferFrom(msg.sender, address(this), amount0),
            "MockPM: pull token0 failed"
        );
        require(
            IMockPullERC20(p.token1).transferFrom(msg.sender, address(this), amount1),
            "MockPM: pull token1 failed"
        );

        tokenId = nextId++;
        ownerOf[tokenId] = p.recipient;
        if (p.recipient.code.length > 0) {
            (bool ok, bytes memory ret) = p.recipient.call(
                abi.encodeWithSignature(
                    "onERC721Received(address,address,uint256,bytes)",
                    msg.sender,
                    address(0),
                    tokenId,
                    bytes("")
                )
            );
            require(
                ok && ret.length == 32 &&
                    abi.decode(ret, (bytes4)) == bytes4(0x150b7a02),
                "MockPM: receiver check failed"
            );
        }

        liquidity = uint128(amount0 + amount1);
        mintCount++;
        lastMint = LastMint({
            token0: p.token0,
            token1: p.token1,
            amount0Desired: p.amount0Desired,
            amount1Desired: p.amount1Desired,
            amount0Used: amount0,
            amount1Used: amount1,
            recipient: p.recipient
        });
    }

    function transferFrom(address from, address to, uint256 tokenId) external {
        require(ownerOf[tokenId] == from, "MockPM: not owner");
        require(to != address(0), "MockPM: zero to");
        ownerOf[tokenId] = to;
    }
}
