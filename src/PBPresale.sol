// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IPBTokenFactoryPresale
 * @notice The narrow slice of PBTokenFactory the presale clone talks to.
 *         The clone reads curve constants for the price-band check, asks
 *         whether the token has graduated (raise-release trigger), and —
 *         the only two token-moving paths — asks the factory to hand
 *         claimed tokens to buyers and to fold unsold tokens back into
 *         the curve. The clone itself never holds or moves tokens:
 *         PBToken's factory-only transfer rule is never bent.
 */
interface IPBTokenFactoryPresale {
    // The two constant getters are deliberately declared WITHOUT
    // `view`: they are pure reads on the real factory, but declaring
    // them non-view keeps initialize()'s call a plain CALL — the
    // clone-init reentrancy test attacks exactly this call path with a
    // hostile factory view, which a STATICCALL would silently neuter.
    function VIRTUAL_ETH() external returns (uint256);
    function INITIAL_SUPPLY() external returns (uint256);
    function isGraduated(address token) external view returns (bool);
    function claimPresaleTokens(address token, address buyer, uint256 amount) external;
    function returnUnsoldToCurve(address token, uint256 amount) external;
}

interface IPBPresaleFactoryOwner {
    function owner() external view returns (address);
}

/**
 * @title PBPresale
 * @notice One token's presale, deployed by PBPresaleFactory as an
 *         EIP-1167 minimal-proxy clone of this single implementation
 *         (spec PB-LAUNCHPAD-PRESALE-SPEC §2.1 — clone-per-presale, the
 *         NFT lane's proven pattern: one audit surface, escrow isolated
 *         per presale). Parameters are written once by initialize() and
 *         are immutable thereafter.
 *
 * WHAT IT HOLDS (spec §2.2)
 * ──────────────────────────────────────────────
 *   • All contributed ETH (escrow) from the first contribution until
 *     finalize → release (success) or per-buyer pull refunds (failure).
 *   • The contribution ledger: per-buyer wei, token entitlements, and
 *     claimed / refunded flags.
 *   • After release: two pull buckets — creatorRaiseOwed and
 *     platformFeesOwed — accrual + claim, CEI-ordered, accrual intact
 *     on a failed claim (the house pattern).
 *
 * WHAT IT NEVER HOLDS / NEVER DOES
 * ──────────────────────────────────────────────
 *   • It never holds tokens and can never move tokens (factory-only —
 *     see the interface above).
 *   • It has NO admin withdrawal path of any kind: no owner sweep, no
 *     pause-and-drain, no upgrade hook. The token-factory owner key
 *     cannot touch this escrow (a tested property).
 *   • Presale ETH never enters the bonding curve and never counts
 *     toward graduation (spec §2.5 — the pools are hermetically
 *     separate, so a creator cannot fake the graduation signal).
 *
 * TERMS (spec §3, all enforced here, in the contract)
 * ──────────────────────────────────────────────
 *   • Allocation: 1%–30% of the 1B supply, carved out of the curve
 *     reserve by the token factory at createToken time.
 *   • Price: fixed wei per whole token, inside the contract-enforced
 *     band [0.25×, 6×] of the launch's curve starting price (computed
 *     from the factory's own constants and the actual allocation).
 *   • Hard cap is DERIVED — allocation × price. There is no
 *     oversubscription: a contribution that would cross it reverts.
 *   • Soft cap: required, ≥ 0.05 ETH, ≤ hard cap. Success is decided
 *     by the contract at finalize from its own totals — and the token
 *     creator's own contributions NEVER count toward it (spec §5.1),
 *     so the creator cannot flip their own presale to success alone.
 *   • Per-wallet min (floor 0.001 ETH) and max, cumulative.
 *   • Optional merkle whitelist (root == 0 ⇒ public). Leaf =
 *     keccak256(abi.encodePacked(account)), pairs sorted — the
 *     PBCollection convention, mirrored exactly.
 *   • Window: start 1h–7d after initialize, duration 1h–14d. The curve
 *     is closed for the whole presale (factory-enforced); claims and
 *     trading open together at finalize (spec §3.5).
 *
 * FINALIZE / CLAIMS / REFUNDS / RELEASE (spec §2.4–§2.7)
 * ──────────────────────────────────────────────
 *   • finalize() is a permissionless crank after endTime. Success =
 *     countable raise (excluding the creator's wallet) ≥ soft cap.
 *     Finalize folds the unsold tranche back to the curve through the
 *     factory — on failure that is the ENTIRE tranche, and the launch
 *     continues as a plain launch.
 *   • Claims (success) and refunds (failure) are pull-based and NEVER
 *     expire. Refund solvency is an identity, not a hope: in failure
 *     state no wei can leave except per-buyer refunds of exactly the
 *     recorded contribution, so balance ≥ Σ un-refunded at all times.
 *   • release() splits the raise — it does not send it: fee bucket =
 *     snapshotted feeBps of gross; creator bucket = the remainder, so
 *     gross = creator + fee exactly (dust to the creator). Release
 *     unlocks at graduation, or 90 days after finalize-success (the
 *     long-stop), whichever comes first.
 *   • cancel() is creator-only and only before the first contribution;
 *     it folds the full tranche back to the curve like a failed
 *     finalize with zero contributions.
 *
 * CONFIG HASH (must match PBTokenFactory's creation record)
 * ──────────────────────────────────────────────
 *   configHash = keccak256(abi.encode(creator, allocation, price,
 *   softCap, minContribution, maxContribution, whitelistRoot,
 *   startTime, endTime, feeBps)) — computed here at initialize from the
 *   enforced terms; PBPresaleFactory registers this clone with the
 *   token factory only if the hash equals the one committed at token
 *   creation. What the creator reviewed is what the contract enforces.
 *
 * REENTRANCY (the NFT lane N0 lesson, mandatory here)
 * ──────────────────────────────────────────────
 *   Declaration initializers never run for clones, so the lock is armed
 *   inside initialize() — and initialize() sets `initialized` and LOCKS
 *   `_lock` (= 2) BEFORE any external call (the price band reads factory
 *   getters), so a hostile factory view cannot reenter initialization
 *   or finalize() mid-init (F8: `_lock` == 1 is the UNLOCKED state).
 *   The lock is restored to 1 when initialize completes. The
 *   implementation contract itself is born initialized and locked.
 */
contract PBPresale {
    // ─── Constants ──────────────────────────────────────────────────────
    uint256 public constant BPS_BASE            = 10_000;
    uint256 public constant MAX_FEE_BPS         = 1_000; // 10% hard cap
    uint256 public constant MIN_ALLOCATION      = 10_000_000 * 10 ** 18;   // 1% of supply
    uint256 public constant MAX_ALLOCATION      = 300_000_000 * 10 ** 18;  // 30% of supply
    uint256 public constant MIN_SOFT_CAP         = 0.05 ether;
    uint256 public constant MIN_CONTRIBUTION_FLOOR = 0.001 ether;
    uint256 public constant MIN_START_DELAY     = 1 hours;
    uint256 public constant MAX_START_DELAY     = 7 days;
    uint256 public constant MIN_DURATION        = 1 hours;
    uint256 public constant MAX_DURATION        = 14 days;
    uint256 public constant LONG_STOP           = 90 days;
    // Price band, as multiples of the curve starting price (§3.1).
    uint256 public constant PRICE_FLOOR_QUARTER = 4; // price ≥ start / 4
    uint256 public constant PRICE_CEILING_MULT  = 6; // price ≤ start × 6

    // ─── Initialization ─────────────────────────────────────────────────
    bool public initialized;

    struct InitParams {
        address token;
        address creator;
        uint256 allocation;         // tokens (18-dec), carved out at creation
        uint256 priceWeiPerToken;   // wei per whole token
        uint256 softCapWei;
        uint256 minContributionWei;
        uint256 maxContributionWei;
        bytes32 whitelistRoot;      // 0 ⇒ public presale
        uint64  startTime;
        uint64  endTime;
    }

    // ─── Terms (written once by initialize) ─────────────────────────────
    address public presaleFactory;  // PBPresaleFactory that deployed this clone
    address public tokenFactory;    // PBTokenFactory
    address public token;
    address public creator;
    uint256 public allocation;
    uint256 public priceWeiPerToken;
    uint256 public softCapWei;
    uint256 public hardCapWei;      // derived: allocation × price
    uint256 public minContributionWei;
    uint256 public maxContributionWei;
    bytes32 public whitelistRoot;
    uint64  public startTime;
    uint64  public endTime;
    uint256 public feeBps;          // snapshotted at creation; never changes
    bytes32 public configHash;

    // ─── Live state ─────────────────────────────────────────────────────
    bool public cancelled;
    bool public finalized;
    bool public success;
    uint64  public finalizedAt;
    bool public released;

    uint256 public totalRaised;              // Σ all contributions (wei)
    uint256 public totalCountable;           // Σ contributions except creator's wallet
    uint256 public contributorCount;
    uint256 public totalEntitled;            // Σ token entitlements (sold at finalize)
    uint256 public totalClaimedTokens;

    mapping(address => uint256) public contributions;
    mapping(address => uint256) public entitlements;
    mapping(address => bool)    public claimed;
    mapping(address => bool)    public refunded;

    // ─── Money buckets (pull-based, stamped at release) ────────────────
    uint256 public creatorRaiseOwed;
    uint256 public platformFeesOwed;

    // ─── Reentrancy guard ───────────────────────────────────────────────
    // initialize() locks it (2) while init runs and restores 1 on
    // completion; the implementation's constructor sets 1. A declaration
    // initializer alone would never run for clones, whose storage starts
    // zeroed — the lock must be set on the init path.
    uint256 private _lock;
    modifier nonReentrant() {
        require(_lock == 1, "PBPresale: reentrant call");
        _lock = 2;
        _;
        _lock = 1;
    }

    // ─── Events (indexer surface — spec §6.5) ───────────────────────────
    event Contributed(address indexed buyer, uint256 amountWei, uint256 cumulativeWei);
    event Finalized(bool success, uint256 totalRaisedWei);
    event Claimed(address indexed buyer, uint256 tokenAmount);
    event Refunded(address indexed buyer, uint256 amountWei);
    event UnsoldReturned(uint256 amount);
    event RaiseReleased(uint256 creatorWei, uint256 feeWei);
    event PresaleCancelled();
    event CreatorRaiseClaimed(address indexed creator, uint256 amount);
    event PlatformFeesClaimed(address indexed owner, uint256 amount);

    // The implementation contract itself is born initialized, so it can
    // never be initialized (or used) directly — only clones can.
    constructor() {
        initialized = true;
        _lock = 1;
    }

    // ─── Initialization (called once by PBPresaleFactory, same tx as clone)
    function initialize(
        InitParams calldata p,
        uint256 _feeBps,
        address _tokenFactory
    ) external {
        require(!initialized, "PBPresale: already initialized");
        // N0 lesson: arm the state and the lock BEFORE any external call.
        // LOCKED (2) while init runs — a hostile factory view reentering
        // finalize() mid-init must revert on the guard (F8: 1 is unlocked).
        initialized = true;
        _lock       = 2;

        require(p.token != address(0), "PBPresale: zero token");
        require(p.creator != address(0), "PBPresale: zero creator");
        require(_tokenFactory != address(0), "PBPresale: zero token factory");
        require(_feeBps <= MAX_FEE_BPS, "PBPresale: fee over hard cap");
        require(
            p.allocation >= MIN_ALLOCATION && p.allocation <= MAX_ALLOCATION,
            "PBPresale: allocation out of range"
        );
        require(p.priceWeiPerToken > 0, "PBPresale: zero price");

        // ── Price band, from the token factory's own constants (§3.1) ──
        uint256 initialSupply = IPBTokenFactoryPresale(_tokenFactory).INITIAL_SUPPLY();
        uint256 virtualEth    = IPBTokenFactoryPresale(_tokenFactory).VIRTUAL_ETH();
        require(p.allocation < initialSupply, "PBPresale: allocation over supply");
        uint256 curveReserve = initialSupply - p.allocation;
        // Curve starting price = wei per whole token at zero real reserve —
        // the same figure PBTokenFactory.getSpotPrice reports at creation.
        uint256 startPrice = (virtualEth * 1e18) / curveReserve;
        require(
            p.priceWeiPerToken * PRICE_FLOOR_QUARTER >= startPrice,
            "PBPresale: price below band floor"
        );
        require(
            p.priceWeiPerToken <= startPrice * PRICE_CEILING_MULT,
            "PBPresale: price above band ceiling"
        );

        // ── Derived hard cap: allocation × price. No oversubscription. ──
        uint256 hardCap = (p.allocation * p.priceWeiPerToken) / 1e18;
        require(hardCap > 0, "PBPresale: zero hard cap");
        require(
            p.softCapWei >= MIN_SOFT_CAP && p.softCapWei <= hardCap,
            "PBPresale: soft cap out of range"
        );
        require(
            p.minContributionWei >= MIN_CONTRIBUTION_FLOOR,
            "PBPresale: min contribution below floor"
        );
        require(
            p.maxContributionWei >= p.minContributionWei &&
                p.maxContributionWei <= hardCap,
            "PBPresale: max contribution out of range"
        );

        // ── Windows (§3.4) ───────────────────────────────────────────────
        require(
            p.startTime >= block.timestamp + MIN_START_DELAY &&
                p.startTime <= block.timestamp + MAX_START_DELAY,
            "PBPresale: start out of range"
        );
        require(
            p.endTime >= p.startTime + MIN_DURATION &&
                p.endTime <= p.startTime + MAX_DURATION,
            "PBPresale: duration out of range"
        );

        presaleFactory     = msg.sender;
        tokenFactory       = _tokenFactory;
        token              = p.token;
        creator            = p.creator;
        allocation         = p.allocation;
        priceWeiPerToken   = p.priceWeiPerToken;
        softCapWei         = p.softCapWei;
        hardCapWei         = hardCap;
        minContributionWei = p.minContributionWei;
        maxContributionWei = p.maxContributionWei;
        whitelistRoot      = p.whitelistRoot;
        startTime          = p.startTime;
        endTime            = p.endTime;
        feeBps             = _feeBps;
        configHash         = _computeConfigHash(p, _feeBps);
        // Init complete: restore the lock to UNLOCKED (1). All external
        // calls are done; the restore is load-bearing — a clone left at
        // 2 would be locked forever (nonReentrant requires 1).
        _lock              = 1;
    }

    function _computeConfigHash(InitParams calldata p, uint256 _feeBps)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                p.creator,
                p.allocation,
                p.priceWeiPerToken,
                p.softCapWei,
                p.minContributionWei,
                p.maxContributionWei,
                p.whitelistRoot,
                p.startTime,
                p.endTime,
                _feeBps
            )
        );
    }

    // ─── State view (spec §2.4 lifecycle; Live/Ended derived from time) ─
    enum State {
        Scheduled,
        Live,
        EndedUnfinalized,
        FinalizedSuccess,
        FinalizedFailed,
        Cancelled
    }

    function state() public view returns (State) {
        if (cancelled) return State.Cancelled;
        if (finalized) return success ? State.FinalizedSuccess : State.FinalizedFailed;
        if (block.timestamp < startTime) return State.Scheduled;
        if (block.timestamp < endTime) return State.Live;
        return State.EndedUnfinalized;
    }

    // ─── Contribute ─────────────────────────────────────────────────────
    /**
     * @notice Buy into the presale at the fixed price. Live window only.
     * @dev Per-wallet min/max are cumulative across all of a wallet's
     *      contributions. A contribution that would cross the hard cap
     *      reverts in full — v1 has no oversubscription and no partial
     *      fills, so first-come until full is the whole rule (D8).
     *      Entitlements use the cumulative-floor method: a buyer's total
     *      entitlement is always floor(cumulative × 1e18 / price), so
     *      rounding can never be farmed by splitting contributions, and
     *      Σ entitlements is exactly the sold amount at finalize. The
     *      sub-token wei remainder stays in the raise (spec §2.6).
     */
    function contribute(bytes32[] calldata proof) external payable nonReentrant {
        require(initialized, "PBPresale: not initialized");
        require(!cancelled, "PBPresale: cancelled");
        require(!finalized, "PBPresale: finalized");
        require(block.timestamp >= startTime, "PBPresale: not started");
        require(block.timestamp < endTime, "PBPresale: ended");
        require(msg.value > 0, "PBPresale: zero contribution");

        if (whitelistRoot != bytes32(0)) {
            bytes32 leaf = keccak256(abi.encodePacked(msg.sender));
            require(_verifyProof(proof, leaf), "PBPresale: not whitelisted");
        }

        uint256 cumulative = contributions[msg.sender] + msg.value;
        require(cumulative >= minContributionWei, "PBPresale: below minimum");
        require(cumulative <= maxContributionWei, "PBPresale: above wallet maximum");
        require(totalRaised + msg.value <= hardCapWei, "PBPresale: hard cap reached");

        if (contributions[msg.sender] == 0) {
            contributorCount += 1;
        }
        contributions[msg.sender] = cumulative;
        totalRaised += msg.value;
        // The creator's own wallet never counts toward the soft cap (§5.1).
        if (msg.sender != creator) {
            totalCountable += msg.value;
        }

        uint256 newEntitlement = (cumulative * 1e18) / priceWeiPerToken;
        totalEntitled += newEntitlement - entitlements[msg.sender];
        entitlements[msg.sender] = newEntitlement;

        emit Contributed(msg.sender, msg.value, cumulative);
    }

    // ─── Cancel (creator-only, before the first contribution) ──────────
    /**
     * @notice Cancel an untouched presale. One-way.
     * @dev Only while zero wei has been contributed — once a single wei
     *      is in, the presale can only run to its end (no rug-by-cancel).
     *      The full tranche folds back to the curve through the factory,
     *      exactly like a failed finalize with zero contributions, and
     *      the launch continues as a plain launch.
     */
    function cancel() external nonReentrant {
        require(msg.sender == creator, "PBPresale: not creator");
        require(!finalized, "PBPresale: finalized");
        require(!cancelled, "PBPresale: cancelled");
        require(totalRaised == 0, "PBPresale: contributions exist");
        cancelled = true;
        finalized = true;
        success = false;
        finalizedAt = uint64(block.timestamp);
        IPBTokenFactoryPresale(tokenFactory).returnUnsoldToCurve(token, allocation);
        emit PresaleCancelled();
        emit UnsoldReturned(allocation);
    }

    // ─── Finalize (permissionless crank) ────────────────────────────────
    /**
     * @notice Settle the presale after its end time. Anyone may call.
     * @dev The outcome is decided purely from the contract's own totals:
     *      countable raise (the creator's wallet excluded, §5.1) at or
     *      above the soft cap ⇒ success. One-way; there is no
     *      re-finalize. Unsold tokens return to the curve inside this
     *      call — on failure that is the entire tranche.
     */
    function finalize() external nonReentrant {
        require(initialized, "PBPresale: not initialized");
        require(!cancelled, "PBPresale: cancelled");
        require(!finalized, "PBPresale: already finalized");
        require(block.timestamp >= endTime, "PBPresale: not ended");

        finalized = true;
        finalizedAt = uint64(block.timestamp);
        success = totalCountable >= softCapWei;

        // Success: the unsold remainder is allocation − entitlements.
        // Failure: nothing was sold (entitlements are void; buyers are
        // refunded instead), so the ENTIRE tranche returns (spec §2.4).
        uint256 unsold = success ? allocation - totalEntitled : allocation;
        IPBTokenFactoryPresale(tokenFactory).returnUnsoldToCurve(token, unsold);

        emit Finalized(success, totalRaised);
        emit UnsoldReturned(unsold);
    }

    // ─── Claim tokens (success; pull; never expires) ────────────────────
    /**
     * @notice Claim your presale tokens after a successful finalize.
     * @dev The factory — never this clone — moves the tokens
     *      (PBToken's factory-only rule). Marked claimed before the
     *      factory call (CEI); a factory revert unwinds the whole claim.
     */
    function claim() external nonReentrant {
        require(finalized && success, "PBPresale: not claimable");
        require(!claimed[msg.sender], "PBPresale: already claimed");
        uint256 amount = entitlements[msg.sender];
        require(amount > 0, "PBPresale: nothing to claim");
        claimed[msg.sender] = true;
        totalClaimedTokens += amount;
        IPBTokenFactoryPresale(tokenFactory).claimPresaleTokens(token, msg.sender, amount);
        emit Claimed(msg.sender, amount);
    }

    // ─── Refund (failure; pull; never expires) ──────────────────────────
    /**
     * @notice Reclaim your full contribution after a failed finalize.
     * @dev Exactly the recorded contribution, once, only in failure
     *      state — that exclusivity is what makes refund solvency an
     *      identity: in failure, balance ≥ Σ un-refunded contributions
     *      at all times. A failed send reverts and the refund stays
     *      claimable (the house non-bricking property).
     */
    function refund() external nonReentrant {
        require(finalized && !success, "PBPresale: not refundable");
        require(!refunded[msg.sender], "PBPresale: already refunded");
        uint256 amount = contributions[msg.sender];
        require(amount > 0, "PBPresale: nothing to refund");
        refunded[msg.sender] = true;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBPresale: refund failed");
        emit Refunded(msg.sender, amount);
    }

    // ─── Release the raise (graduation, or the 90-day long-stop) ───────
    /**
     * @notice Convert the escrow into the two pull buckets. A split, not
     *         a send: no ETH leaves this contract in release().
     * @dev Unlocks on the FIRST of (a) the token graduating, or (b) 90
     *      days after finalize-success (spec §2.7/D5 — the creator's
     *      payday requires a real listing, or a long wait; a creator
     *      who walks away is not paid for walking away). Fee = the
     *      snapshotted feeBps of gross; creator bucket takes the rest,
     *      so gross = creator + fee exactly, dust included.
     */
    function release() external nonReentrant {
        require(finalized && success, "PBPresale: not releasable");
        require(!released, "PBPresale: already released");
        bool graduated = IPBTokenFactoryPresale(tokenFactory).isGraduated(token);
        bool longStopReached = block.timestamp >= uint256(finalizedAt) + LONG_STOP;
        require(graduated || longStopReached, "PBPresale: raise still locked");

        uint256 fee = (totalRaised * feeBps) / BPS_BASE;
        platformFeesOwed  += fee;
        creatorRaiseOwed  += totalRaised - fee;
        released = true;

        emit RaiseReleased(totalRaised - fee, fee);
    }

    // ─── Pull claims on the buckets ─────────────────────────────────────
    /// @notice The creator claims their released raise. Pull-based: the
    ///         accrual is zeroed before the send; a failed send reverts
    ///         and the accrual stays intact.
    function claimCreatorRaise() external nonReentrant {
        require(msg.sender == creator, "PBPresale: not creator");
        uint256 amount = creatorRaiseOwed;
        require(amount > 0, "PBPresale: no raise to claim");
        creatorRaiseOwed = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBPresale: raise claim failed");
        emit CreatorRaiseClaimed(msg.sender, amount);
    }

    /// @notice The PBPresaleFactory owner (the cold LaunchPad owner key)
    ///         claims this clone's accrued platform fees — the same
    ///         claim shape as the NFT collections'. Nobody else can call
    ///         it, and the fee can only ever go to that owner address.
    function claimPlatformFees() external nonReentrant {
        address factoryOwner = IPBPresaleFactoryOwner(presaleFactory).owner();
        require(msg.sender == factoryOwner, "PBPresale: not platform owner");
        uint256 amount = platformFeesOwed;
        require(amount > 0, "PBPresale: no fees to claim");
        platformFeesOwed = 0;
        (bool sent, ) = factoryOwner.call{value: amount}("");
        require(sent, "PBPresale: fee claim failed");
        emit PlatformFeesClaimed(factoryOwner, amount);
    }

    // ─── Views ──────────────────────────────────────────────────────────
    /// @notice Tokens a buyer may claim right now (0 unless the presale
    ///         finalized successful and they haven't claimed).
    function claimableTokens(address buyer) external view returns (uint256) {
        if (!finalized || !success || claimed[buyer]) return 0;
        return entitlements[buyer];
    }

    /// @notice Wei a buyer may refund right now.
    function refundableWei(address buyer) external view returns (uint256) {
        if (!finalized || success || refunded[buyer]) return 0;
        return contributions[buyer];
    }

    // ─── Merkle proof (PBCollection convention: sorted pairs) ──────────
    function _verifyProof(bytes32[] calldata proof, bytes32 leaf)
        internal
        view
        returns (bool)
    {
        bytes32 computed = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            computed = computed < p
                ? keccak256(abi.encodePacked(computed, p))
                : keccak256(abi.encodePacked(p, computed));
        }
        return computed == whitelistRoot;
    }

    // No receive(): contributions arrive only through contribute(), so
    // stray ETH can never enter the escrow outside the ledger — the
    // escrow accounting identity (balance == ledger) depends on it.
}
