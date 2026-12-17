// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC721Minimal {
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
    function safeTransferFrom(address from, address to, uint256 tokenId, bytes calldata data) external;
}

/**
 * @title PBLiquidityLocker
 * @notice Minimal time-lock for Uniswap V3/Aerodrome Slipstream position NFTs.
 *
 * The locker never grants an allowance to the position manager. A position is
 * transferred into this contract once, recorded with its unlock timestamp, and
 * can only be withdrawn by the locker owner after that timestamp.
 */
contract PBLiquidityLocker {
    address public immutable owner;

    // Minimum lock duration, enforced at lock time: 180 days (≈ 6 months).
    // LaunchPad policy (settled 2026-10-21): graduated liquidity must stay
    // locked at least this long; shorter locks are rejected outright.
    uint256 public constant MIN_LOCK_DURATION = 180 days;

    struct Lock {
        address positionManager;
        address depositor;
        uint256 unlockTime;
    }

    mapping(uint256 => Lock) public locks;

    event LiquidityLocked(
        address indexed positionManager,
        uint256 indexed tokenId,
        address indexed depositor,
        uint256 unlockTime
    );
    event LiquidityUnlocked(
        address indexed positionManager,
        uint256 indexed tokenId,
        address indexed recipient
    );

    modifier onlyOwner() {
        require(msg.sender == owner, "PBLiquidityLocker: not owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    function lock(
        address positionManager,
        uint256 tokenId,
        uint256 unlockTime
    ) external {
        require(positionManager != address(0), "PBLiquidityLocker: zero manager");
        require(
            unlockTime >= block.timestamp + MIN_LOCK_DURATION,
            "PBLiquidityLocker: lock below minimum duration"
        );
        require(locks[tokenId].positionManager == address(0), "PBLiquidityLocker: already locked");

        locks[tokenId] = Lock({
            positionManager: positionManager,
            depositor: msg.sender,
            unlockTime: unlockTime
        });
        IERC721Minimal(positionManager).safeTransferFrom(msg.sender, address(this), tokenId);
        emit LiquidityLocked(positionManager, tokenId, msg.sender, unlockTime);
    }

    function unlock(uint256 tokenId, address recipient) external onlyOwner {
        Lock memory item = locks[tokenId];
        require(item.positionManager != address(0), "PBLiquidityLocker: unknown token");
        require(block.timestamp >= item.unlockTime, "PBLiquidityLocker: still locked");
        require(recipient != address(0), "PBLiquidityLocker: zero recipient");

        delete locks[tokenId];
        IERC721Minimal(item.positionManager).safeTransferFrom(address(this), recipient, tokenId);
        emit LiquidityUnlocked(item.positionManager, tokenId, recipient);
    }

    function onERC721Received(
        address,
        address,
        uint256,
        bytes calldata
    ) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}