// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PBPresale.sol";

/**
 * @title IPBTokenFactoryPresaleAdmin
 * @notice The slice of PBTokenFactory that PBPresaleFactory needs:
 *         who created a token (only that wallet may deploy its presale),
 *         and the registration call that makes a clone official.
 */
interface IPBTokenFactoryPresaleAdmin {
    function tokenCreator(address token) external view returns (address);
    function presaleConfigHashOf(address token) external view returns (bytes32);
    function presaleReservedOf(address token) external view returns (uint256);
    function registerPresale(address token, address clone) external;
}

/**
 * @title PBPresaleFactory
 * @notice Factory for the LaunchPad presale module (spec
 *         PB-LAUNCHPAD-PRESALE-SPEC §2.1). Deploys each presale as an
 *         EIP-1167 minimal-proxy clone of one PBPresale implementation
 *         and registers it with the token factory — atomically, in one
 *         transaction — so every presale runs byte-identical logic (one
 *         audit surface) and escrows are isolated per presale.
 *
 * CUSTODY (the LaunchPad key law, in force)
 * ──────────────────────────────────────────────
 *   The factory owner is the cold LaunchPad owner key — the same
 *   dedicated key as the token and NFT lanes. The master wallet is
 *   never involved. The owner can: set the platform fee for FUTURE
 *   presales (snapshotted into each clone at creation, hard-capped at
 *   10% in code), transfer factory ownership, and claim each clone's
 *   accrued platform fees (the clone's claimPlatformFees gates on this
 *   contract's owner()). The owner CANNOT touch a live presale: no
 *   function here or in PBPresale lets anyone alter terms, redirect
 *   escrow, force an outcome, or withdraw a buyer's money.
 *
 * REGISTRATION DISCIPLINE
 * ──────────────────────────────────────────────
 *   deployPresale is callable only by the token's creator, and only
 *   for a token the token factory recorded a presale commitment for.
 *   initialize() runs inside the same transaction as the clone's
 *   creation (a fresh clone can never be initialized by anyone else
 *   first), and registration completes the handshake: the token
 *   factory verifies this clone's config hash against the hash the
 *   creator committed at createToken time — what the creator reviewed
 *   is what the contract enforces. A registration the token factory
 *   rejects reverts the whole deployment, clone included.
 */
contract PBPresaleFactory {
    // ─── Constants ──────────────────────────────────────────────────────
    uint256 public constant MAX_FEE_BPS     = 1_000; // 10% hard cap
    uint256 public constant DEFAULT_FEE_BPS = 300;   // 3% of the raise (D2)

    // ─── State ──────────────────────────────────────────────────────────
    address public owner;
    address public immutable presaleImplementation;
    address public immutable tokenFactory;
    uint256 public presaleFeeBps = DEFAULT_FEE_BPS;

    address[] public allPresales;
    mapping(address => bool) public isPresale;
    // token → its one registered presale clone
    mapping(address => address) public presaleOf;

    // ─── Events ─────────────────────────────────────────────────────────
    event PresaleDeployed(
        address indexed token,
        address indexed clone,
        address indexed creator,
        uint256 timestamp
    );
    event PresaleFeeUpdated(uint256 previousBps, uint256 nextBps);
    event OwnershipTransferred(address indexed previous, address indexed next);

    modifier onlyOwner() {
        require(msg.sender == owner, "PBPresaleFactory: not owner");
        _;
    }

    constructor(address _presaleImplementation, address _tokenFactory) {
        require(_presaleImplementation != address(0), "PBPresaleFactory: zero implementation");
        require(_tokenFactory != address(0), "PBPresaleFactory: zero token factory");
        owner = msg.sender;
        presaleImplementation = _presaleImplementation;
        tokenFactory = _tokenFactory;
    }

    // ─── Presale creation ───────────────────────────────────────────────
    /**
     * @notice Deploy the presale clone for a token and register it with
     *         the token factory — one atomic transaction.
     * @dev The caller must be the token's creator (read from the token
     *      factory, never trusted from the caller) and becomes the
     *      clone's creator. All term validation lives in
     *      PBPresale.initialize (one source of truth); a term the clone
     *      rejects reverts the whole deployment. The caller passes the
     *      fee committed at creation (the same fee used to compute the
     *      creation hash); the factory verifies the clone's config hash
     *      against the commitment before registration, so a fee change
     *      between creation and deployment cannot brick the presale
     *      (F9). presaleFeeBps remains the default for future presales.
     * @param feeBps The fee (bps) committed at token creation.
     */
    function deployPresale(PBPresale.InitParams calldata params, uint256 feeBps)
        external
        returns (address clone)
    {
        require(params.token != address(0), "PBPresaleFactory: zero token");
        require(feeBps <= MAX_FEE_BPS, "PBPresaleFactory: fee over hard cap");
        require(
            IPBTokenFactoryPresaleAdmin(tokenFactory).presaleConfigHashOf(params.token) != bytes32(0),
            "PBPresaleFactory: no presale committed"
        );
        require(
            msg.sender == IPBTokenFactoryPresaleAdmin(tokenFactory).tokenCreator(params.token),
            "PBPresaleFactory: not token creator"
        );
        // H-01 defense in depth (PB-REV-2026-001): the allocation in the
        // terms about to be enforced must equal the tranche the token
        // factory actually reserved at creation. The token factory
        // re-checks the same equality at registration; checking here
        // fails the deployment before a mismatched clone exists.
        require(
            params.allocation ==
                IPBTokenFactoryPresaleAdmin(tokenFactory).presaleReservedOf(params.token),
            "PBPresaleFactory: allocation mismatch"
        );
        require(presaleOf[params.token] == address(0), "PBPresaleFactory: presale exists");

        clone = _clone(presaleImplementation);

        PBPresale.InitParams memory p = params;
        p.creator = msg.sender; // the caller is always the creator
        PBPresale(clone).initialize(p, feeBps, tokenFactory);

        // F9: verify the clone's hash against the creation commitment
        // BEFORE registration. The fee passed here must be the
        // creation-time fee — a fee change between creation and
        // deployment can no longer brick the presale, and a wrong fee
        // fails here with a clear error instead of inside registration.
        require(
            PBPresale(clone).configHash() ==
                IPBTokenFactoryPresaleAdmin(tokenFactory).presaleConfigHashOf(params.token),
            "PBPresaleFactory: config hash mismatch"
        );
        // Registration re-verifies the same hash inside the token
        // factory. A mismatch reverts here, unwinding the clone with it.
        IPBTokenFactoryPresaleAdmin(tokenFactory).registerPresale(params.token, clone);

        presaleOf[params.token] = clone;
        allPresales.push(clone);
        isPresale[clone] = true;

        emit PresaleDeployed(params.token, clone, msg.sender, block.timestamp);
    }

    /// @dev Standard EIP-1167 minimal proxy creation (the NFT lane's
    ///      exact pattern). Init code (55 bytes):
    ///      3d602d80600a3d3981f3 | 363d3d373d3d3d363d73 | <implementation>
    ///      | 5af43d82803e903d91602b57fd5bf3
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

    // ─── Admin (future presales + the platform's own money only) ───────
    /**
     * @notice Set the presale fee for FUTURE presales. Hard-capped at
     *         10% in contract — no key-holder can raise it past that.
     *         Live presales keep the fee they were created with
     *         (snapshotted in PBPresale.initialize).
     */
    function setPresaleFeeBps(uint256 newFeeBps) external onlyOwner {
        require(newFeeBps <= MAX_FEE_BPS, "PBPresaleFactory: fee over hard cap");
        emit PresaleFeeUpdated(presaleFeeBps, newFeeBps);
        presaleFeeBps = newFeeBps;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "PBPresaleFactory: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function totalPresales() external view returns (uint256) {
        return allPresales.length;
    }

    receive() external payable {}
}
