// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PBCollection.sol";

/**
 * @title PBNFTFactory
 * @notice Factory for the PoorBoyAI LaunchPad NFT lane. Deploys each drop
 *         as an EIP-1167 minimal-proxy clone of one PBCollection
 *         implementation, so every collection runs byte-identical logic
 *         (one audit surface) at a fraction of a full deploy's gas.
 *
 * CUSTODY (spec §5 — the LaunchPad key law, verbatim in force)
 * ────────────────────────────────────────────────────────────
 *   The factory owner is the cold LaunchPad owner key (Rowdy's vault) —
 *   the same dedicated key as the token lane. The master wallet is never
 *   involved in LaunchPad in any form. The owner can: set the platform
 *   fee for FUTURE drops (hard-capped at MAX_PLATFORM_FEE_BPS), transfer
 *   factory ownership, and claim the platform's accrued mint fees from
 *   collections (each collection's claimPlatformFees gates on this
 *   contract's owner()). The owner CANNOT touch a live drop: no function
 *   here or in PBCollection lets the factory owner mint from, reprice,
 *   pause, reveal, or seize anything in someone's collection.
 *
 *   Minting needs no platform key at all — it is a public function on
 *   the collection, paid by the minter. There is no graduator analog:
 *   the NFT lane has no settlement leg, so it deletes the token lane's
 *   most dangerous flow rather than copying it.
 */
contract PBNFTFactory {
    // ─── Constants ──────────────────────────────────────────────────────
    uint256 public constant MAX_PLATFORM_FEE_BPS = 1_000; // 10% hard cap
    uint256 public constant DEFAULT_PLATFORM_FEE_BPS = 500; // 5%

    // ─── State ──────────────────────────────────────────────────────────
    address public owner;
    address public immutable collectionImplementation;
    uint256 public platformFeeBps = DEFAULT_PLATFORM_FEE_BPS;

    address[] public allCollections;
    mapping(address => bool) public isCollection;

    // ─── Events ─────────────────────────────────────────────────────────
    event CollectionCreated(
        address indexed collection,
        address indexed creator,
        string  name,
        string  symbol,
        uint256 timestamp
    );
    event PlatformFeeUpdated(uint256 previousBps, uint256 nextBps);
    event OwnershipTransferred(address indexed previous, address indexed next);

    modifier onlyOwner() {
        require(msg.sender == owner, "PBNFTFactory: not owner");
        _;
    }

    constructor(address _collectionImplementation) {
        require(
            _collectionImplementation != address(0),
            "PBNFTFactory: zero implementation"
        );
        owner = msg.sender;
        collectionImplementation = _collectionImplementation;
    }

    // ─── Collection creation ────────────────────────────────────────────
    /**
     * @notice Deploy a new NFT drop as a clone of the implementation and
     *         initialize it with the creator's parameters — atomically, in
     *         one transaction, so a fresh clone can never be initialized
     *         by anyone else first.
     * @dev The caller becomes the collection's creator. All parameter
     *      validation lives in PBCollection.initialize (one source of
     *      truth); a parameter the collection rejects reverts the whole
     *      creation, clone included. The current platformFeeBps is
     *      snapshotted into the clone: later fee changes apply to future
     *      drops only.
     */
    function createCollection(PBCollection.InitParams calldata params)
        external
        returns (address collection)
    {
        collection = _clone(collectionImplementation);

        PBCollection.InitParams memory p = params;
        p.creator = msg.sender; // the caller is always the creator
        PBCollection(collection).initialize(p, platformFeeBps);

        allCollections.push(collection);
        isCollection[collection] = true;

        emit CollectionCreated(
            collection,
            msg.sender,
            params.name,
            params.symbol,
            block.timestamp
        );
    }

    /// @dev Standard EIP-1167 minimal proxy creation. Init code (55 bytes):
    ///      3d602d80600a3d3981f3 | 363d3d373d3d3d363d73 | <implementation>
    ///      | 5af43d82803e903d91602b57fd5bf3
    ///      Words below are high-aligned so the code lands at ptr exactly.
    function _clone(address implementation) internal returns (address instance) {
        assembly {
            let ptr := mload(0x40)
            mstore(
                ptr,
                0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000
            )
            mstore(add(ptr, 0x14), shl(0x60, implementation))
            mstore(
                add(ptr, 0x28),
                0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000
            )
            instance := create(0, ptr, 0x37)
            if iszero(instance) {
                revert(0, 0)
            }
        }
    }

    // ─── Admin (future drops + the platform's own money only) ───────────
    /**
     * @notice Set the platform mint fee for FUTURE drops. Hard-capped at
     *         10% in contract — no key-holder can raise it past that.
     *         Live drops keep the fee they were created with (snapshotted
     *         in PBCollection.initialize).
     */
    function setPlatformFeeBps(uint256 newFeeBps) external onlyOwner {
        require(
            newFeeBps <= MAX_PLATFORM_FEE_BPS,
            "PBNFTFactory: fee over hard cap"
        );
        emit PlatformFeeUpdated(platformFeeBps, newFeeBps);
        platformFeeBps = newFeeBps;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "PBNFTFactory: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function totalCollections() external view returns (uint256) {
        return allCollections.length;
    }

    receive() external payable {}
}
