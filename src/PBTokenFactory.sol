// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PBToken.sol";

/**
 * @title IPBPresaleClone
 * @notice The slice of a PBPresale clone the factory verifies at
 *         registration time: the token it serves, its creator, the
 *         config hash of its enforced terms, and its allocation (the
 *         one term the factory has independent knowledge of — how many
 *         tokens it actually set aside — bound at registration since
 *         PB-REV-2026-001-H-01).
 */
interface IPBPresaleClone {
    function token() external view returns (address);
    function creator() external view returns (address);
    function configHash() external view returns (bytes32);
    function allocation() external view returns (uint256);
}

/**
 * @title PBTokenFactory
 * @notice Pump.fun-style meme coin factory for the PoorBoyAI launchpad on Base.
 *
 * BONDING CURVE (constant-product virtual AMM)
 * ─────────────────────────────────────────────
 * Each token has two reserves tracked by the factory:
 *   • ethReserve   — real ETH held for that token (starts at 0)
 *   • tokenReserve — tokens still available on the curve (starts at INITIAL_SUPPLY)
 *
 * A "virtual" ETH offset (VIRTUAL_ETH) is added so the curve starts at a
 * non-zero price even before any real ETH flows in:
 *
 *   effectiveEth = ethReserve + VIRTUAL_ETH
 *   k            = effectiveEth * tokenReserve  (recalculated per-token at creation)
 *
 * Buy:  tokens_out = tokenReserve - k / (effectiveEth + net_eth_in)
 * Sell: eth_out    = effectiveEth - k / (tokenReserve + tokens_in)  [then subtract VIRTUAL_ETH]
 *
 * Fees (deducted from the incoming amount before the curve calculation):
 *   • Platform fee  1.00% → collected by this contract, withdrawable by owner
 *   • Creator fee   0.50% → accrued in this contract per token (pull-based);
 *                         the token creator claims it via claimCreatorFees().
 *                         Trades never depend on the creator being able to
 *                         receive ETH, so a non-receiving creator address can
 *                         never brick its own token's trading.
 *
 * Launch fee (decided 2026-10-22, reversing the original free-creation
 * policy): createToken requires msg.value to equal `launchFeeWei` exactly
 * — underpaying or overpaying reverts. The fee is a flat $1 anti-junk
 * charge on every launch, every tier, no waivers; because a contract
 * cannot read USD, the owner keeps `launchFeeWei` at ≈ $1 worth of ETH
 * (setLaunchFeeWei, applies to FUTURE launches only). Paid fees accrue
 * pull-based in `launchFeesOwed`, claimed by the owner via
 * claimLaunchFees() — nothing is ever pushed. `launchFeeWei` may be set
 * to 0 (testnet convenience); mainnet launches with it set ≈ $1 and the
 * W6 arm checklist verifies the on-chain value before the pad opens.
 *
 * Graduation:
 *   When a token's ethReserve reaches GRADUATION_THRESHOLD, a GraduationReady
 *   event is emitted and trading is paused. Graduation is then settled either
 *   by the owner calling graduate(token, recipient) with an explicit
 *   recipient (manual fallback), or by the owner OR the configured graduator
 *   calling graduate(token), which pays out only to the owner-configured
 *   graduationRecipient (the liquidity worker). The graduator key can start
 *   an authorized graduation but can never choose where the funds go, and
 *   holds no other power (no fee withdrawal, no role management).
 *
 * Presale (module spec PB-LAUNCHPAD-PRESALE-SPEC §2.3 — the whole delta):
 *   createTokenWithPresale additionally takes an allocation (1%–30% of
 *   supply) and a hash of the presale terms the creator committed to.
 *   The factory splits its reserve at creation: the presale tranche is
 *   recorded as presaleReserved and the curve trades only the rest;
 *   curve trading stays disabled until the presale resolves. Three
 *   gated calls meet the presale clone (which holds the ETH and the
 *   ledger but can never hold tokens — PBToken's factory-only rule is
 *   never bent): registerPresale (PBPresaleFactory only, config-hash
 *   verified), claimPresaleTokens and returnUnsoldToCurve (the token's
 *   registered clone only). lapsePresale is permissionless: if no clone
 *   registers within 1 hour of creation, anyone can fold the tranche
 *   back into the curve so a launch can never strand in limbo. With
 *   allocation = 0 every presale field is inert and the creation path
 *   is identical to the pre-presale factory.
 */
contract PBTokenFactory {
    // ─── Constants ──────────────────────────────────────────────────────────
    uint256 public constant INITIAL_SUPPLY        = 1_000_000_000 * 10 ** 18; // 1B tokens
    uint256 public constant VIRTUAL_ETH           = 1_073_000_000_000_000_000; // 1.073 ETH
    uint256 public constant GRADUATION_THRESHOLD  = 4_200_000_000_000_000_000; // 4.2 ETH
    uint256 public constant PLATFORM_FEE_BPS      = 100;   // 1.00%
    uint256 public constant CREATOR_FEE_BPS       = 50;    // 0.50%
    uint256 public constant BPS_BASE              = 10_000;

    // ─── Presale bounds (module spec §1.2) ──────────────────────────────
    uint256 public constant PRESALE_MIN_ALLOCATION = 10_000_000 * 10 ** 18;   // 1% of supply
    uint256 public constant PRESALE_MAX_ALLOCATION = 300_000_000 * 10 ** 18;  // 30% of supply
    uint256 public constant PRESALE_REGISTRATION_WINDOW = 1 hours;

    // ─── State ──────────────────────────────────────────────────────────────
    address public owner;
    uint256 public platformFeesAccrued;

    // ─── Launch fee (2026-10-22) ────────────────────────────────────────────
    // Exact ETH amount createToken requires (flat $1 at the live rate, kept
    // ≈ $1 by the owner). 0 = fee disabled (testnet convenience). A change
    // applies to future launches only — creation reads the current value.
    uint256 public launchFeeWei;
    // Launch fees paid, accrued pull-based for the owner to claim.
    uint256 public launchFeesOwed;

    // ─── Graduation roles (W0 custody split) ────────────────────────────────
    // Dedicated hot-key role: may call the no-argument graduate() only.
    // address(0) = role disabled. Settable by the owner only.
    address public graduator;
    // The only payout address the graduator path can ever use (the liquidity
    // worker). Settable by the owner only; the graduator cannot redirect it.
    address public graduationRecipient;

    // ─── Pull-based creator fees ────────────────────────────────────────────
    // tokenAddress → ETH owed to that token's creator, claimed via
    // claimCreatorFees(). Accrues on every buy and sell.
    mapping(address => uint256) public creatorFeesOwed;

    // ─── Creator fee split (2026-10-30) ────────────────────────────────────
    // Optional per-token split of the creator's 0.5% fee, fixed at
    // creation and never changeable (no setter exists). Empty
    // recipients = no split: today's single-creator claim path.
    // tokenAddress → split recipients (≤ SPLIT_MAX_RECIPIENTS).
    mapping(address => address[]) public tokenSplitRecipients;
    // tokenAddress → recipient → bps share (sum exactly BPS_BASE).
    mapping(address => mapping(address => uint256)) public tokenSplitBps;
    // tokenAddress → recipient → wei already claimed via the split path.
    mapping(address => mapping(address => uint256)) public tokenSplitClaimed;
    // tokenAddress → total wei claimed via the split path (dust from
    // integer division stays pooled and compounds into later claims).
    mapping(address => uint256) public tokenSplitTotalClaimed;
    // Max wallets on one split, set by Rowdy 2026-10-30.
    uint256 public constant SPLIT_MAX_RECIPIENTS = 10;

    // ─── Presale wiring (module spec §2.3) ──────────────────────────────
    // The PBPresaleFactory address: the only caller registerPresale
    // accepts. Set by the owner; the setter locks forever once the first
    // presale registers (the same one-way discipline as the graduator
    // configuration), so the registration authority can never be swapped
    // underneath live presales.
    address public presaleFactory;
    bool public presaleFactoryLocked;
    // keccak256 of the runtime code a registered presale clone must
    // carry — the EIP-1167 minimal-proxy code of the approved PBPresale
    // implementation. registerPresale rejects any other code, so the
    // token()/creator()/configHash()/allocation() answers it trusts can
    // only come from genuine PBPresale code (whose configHash is
    // computed over its own real terms, allocation included — a
    // hand-made clone cannot lie about either). Zero = unset =
    // registration impossible: fail-closed until the owner arms a
    // genuine presale stack. Set via setPresaleCloneCodehash; freezes
    // together with the presaleFactory pointer at first registration.
    bytes32 public presaleCloneCodehash;

    struct TokenInfo {
        address tokenAddress;
        address creator;
        uint256 ethReserve;        // real ETH in the curve
        uint256 tokenReserve;      // tokens left on the curve
        uint256 k;                 // constant product (set at creation)
        bool    graduationReady;  // threshold reached; trading is paused
        bool    graduated;
        uint256 createdAt;
        // ── Presale tranche (appended; all zero/inert for plain launches)
        uint256 presaleReserved;   // tokens reserved for the presale (the
                                   // unsold remainder pre-finalize; exactly
                                   // the sold amount after unsold returns)
        uint256 presaleSold;       // tokens sold by the presale (set when
                                   // the unsold remainder returns)
        uint256 presaleClaimed;    // tokens already claimed by buyers
        address presaleClone;      // the registered PBPresale clone
        bytes32 presaleConfigHash; // terms hash committed at creation
        bool    presaleResolved;   // true once no presale is outstanding
                                   // (always true for plain launches);
                                   // curve trading requires it
        bool    presaleUnsoldReturned; // returnUnsoldToCurve ran (once)
    }

    // tokenAddress → TokenInfo
    mapping(address => TokenInfo) public tokens;
    // All deployed token addresses, in order
    address[] public allTokens;

    // ─── Events ─────────────────────────────────────────────────────────────
    event TokenCreated(
        address indexed tokenAddress,
        address indexed creator,
        string  name,
        string  symbol,
        uint256 timestamp
    );
    event Trade(
        address indexed tokenAddress,
        address indexed trader,
        bool    isBuy,
        uint256 ethAmount,
        uint256 tokenAmount,
        uint256 newPrice,       // wei per token (scaled ×1e18)
        uint256 timestamp
    );
    event GraduationReady(
        address indexed tokenAddress,
        uint256 ethReserve,
        uint256 tokenReserve
    );
    event GraduationStarted(
        address indexed tokenAddress,
        address indexed recipient,
        uint256 ethAmount,
        uint256 tokenAmount
    );
    event Graduated(
        address indexed tokenAddress,
        address indexed recipient,
        uint256 ethAmount,
        uint256 tokenAmount
    );
    event OwnershipTransferred(address indexed previous, address indexed next);
    event LaunchFeeUpdated(uint256 previous, uint256 next);
    event LaunchFeePaid(
        address indexed creator,
        address indexed tokenAddress,
        uint256 amount
    );
    event LaunchFeesClaimed(address indexed owner, uint256 amount);
    event GraduatorUpdated(address indexed previous, address indexed next);
    event GraduationRecipientUpdated(address indexed previous, address indexed next);
    event CreatorFeesClaimed(
        address indexed tokenAddress,
        address indexed creator,
        uint256 amount
    );
    event FeeSplitSet(
        address indexed tokenAddress,
        address indexed creator,
        address[] recipients,
        uint256[] bps
    );
    event CreatorFeeShareClaimed(
        address indexed tokenAddress,
        address indexed recipient,
        uint256 amount
    );
    event PresaleFactoryUpdated(address indexed previous, address indexed next);
    event PresaleDeclared(
        address indexed tokenAddress,
        uint256 allocation,
        bytes32 configHash
    );
    event PresaleRegistered(
        address indexed tokenAddress,
        address indexed clone,
        bytes32 configHash
    );
    event PresaleLapsed(address indexed tokenAddress, uint256 amountReturned);
    event PresaleUnsoldReturned(
        address indexed tokenAddress,
        uint256 amountReturned,
        uint256 amountSold
    );

    // ─── Modifiers ──────────────────────────────────────────────────────────
    modifier onlyOwner() {
        require(msg.sender == owner, "PBTokenFactory: not owner");
        _;
    }

    // ─── Constructor ────────────────────────────────────────────────────────
    constructor() {
        owner = msg.sender;
    }

    // ─── Token Creation ─────────────────────────────────────────────────────
    /**
     * @notice Deploy a new meme coin on the bonding curve.
     * @dev    Anyone can create a token. Requires msg.value to equal
     *         launchFeeWei exactly (the flat $1 launch fee; 0 while the
     *         fee is disabled) — underpaying or overpaying reverts, and a
     *         reverted creation never pays the fee. The fee accrues
     *         pull-based in launchFeesOwed.
     */
    function createToken(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl
    ) external payable returns (address tokenAddress) {
        return _createToken(
            _name,
            _symbol,
            _description,
            _imageUrl,
            _websiteUrl,
            _twitterUrl,
            _telegramUrl,
            0,
            bytes32(0)
        );
    }

    /**
     * @notice Deploy a new meme coin with a presale tranche (module spec
     *         §1.1/§2.3). Same launch fee, same flow — plus an allocation
     *         carved out of the curve reserve at creation and the hash of
     *         the presale terms the creator committed to.
     * @dev Allocation bounds are enforced here, in the factory: 1%–30%
     *      of supply. The curve tranche becomes INITIAL_SUPPLY −
     *      allocation (its starting price rises mechanically — §1.3 —
     *      and k is computed on the tranche actually on the curve).
     *      Curve trading stays disabled until the presale resolves
     *      (finalize, cancel, or lapse). The terms themselves are
     *      enforced by the presale clone at initialize; registration
     *      (§ registerPresale) binds the two via the config hash.
     */
    function createTokenWithPresale(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        uint256 allocation,
        bytes32 presaleConfigHash
    ) external payable returns (address tokenAddress) {
        require(
            allocation >= PRESALE_MIN_ALLOCATION &&
                allocation <= PRESALE_MAX_ALLOCATION,
            "PBTokenFactory: allocation out of range"
        );
        require(presaleConfigHash != bytes32(0), "PBTokenFactory: zero config hash");
        return _createToken(
            _name,
            _symbol,
            _description,
            _imageUrl,
            _websiteUrl,
            _twitterUrl,
            _telegramUrl,
            allocation,
            presaleConfigHash
        );
    }

    /**
     * @notice Deploy a new meme coin with a creator fee split (EOD item
     *         8, Rowdy's go 2026-10-30). Same launch fee, same flow as
     *         createToken — plus up to SPLIT_MAX_RECIPIENTS wallets
     *         dividing the creator's 0.5% fee. The split is fixed at
     *         creation and can never be changed: there is no setter.
     *         Each recipient pulls their own share via
     *         claimCreatorFeeShare(); the single-creator claimCreatorFees
     *         reverts on split tokens. A split creation requires at
     *         least one recipient — plain launches use createToken.
     */
    function createTokenWithSplit(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        address[] calldata splitRecipients,
        uint256[] calldata splitBps
    ) external payable returns (address tokenAddress) {
        tokenAddress = _createToken(
            _name,
            _symbol,
            _description,
            _imageUrl,
            _websiteUrl,
            _twitterUrl,
            _telegramUrl,
            0,
            bytes32(0)
        );
        _setFeeSplit(tokenAddress, splitRecipients, splitBps);
    }

    /**
     * @notice Presale launch with a creator fee split: the presale
     *         bounds and config-hash checks of createTokenWithPresale
     *         plus the split of createTokenWithSplit.
     */
    function createTokenWithPresaleSplit(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        uint256 allocation,
        bytes32 presaleConfigHash,
        address[] calldata splitRecipients,
        uint256[] calldata splitBps
    ) external payable returns (address tokenAddress) {
        require(
            allocation >= PRESALE_MIN_ALLOCATION &&
                allocation <= PRESALE_MAX_ALLOCATION,
            "PBTokenFactory: allocation out of range"
        );
        require(presaleConfigHash != bytes32(0), "PBTokenFactory: zero config hash");
        tokenAddress = _createToken(
            _name,
            _symbol,
            _description,
            _imageUrl,
            _websiteUrl,
            _twitterUrl,
            _telegramUrl,
            allocation,
            presaleConfigHash
        );
        _setFeeSplit(tokenAddress, splitRecipients, splitBps);
    }

    /**
     * @dev Validate and store a fee split for a freshly created token.
     *      Called once, inside the creation transaction: a revert
     *      anywhere reverts the whole creation, so no token can ever
     *      exist with a half-stored split.
     */
    function _setFeeSplit(
        address tokenAddress,
        address[] calldata recipients,
        uint256[] calldata bps
    ) internal {
        require(recipients.length == bps.length, "PBTokenFactory: split length mismatch");
        require(
            recipients.length > 0 &&
                recipients.length <= SPLIT_MAX_RECIPIENTS,
            "PBTokenFactory: split size"
        );
        uint256 sum;
        for (uint256 i; i < recipients.length; i++) {
            require(recipients[i] != address(0), "PBTokenFactory: split zero address");
            require(bps[i] > 0, "PBTokenFactory: split zero share");
            require(
                tokenSplitBps[tokenAddress][recipients[i]] == 0,
                "PBTokenFactory: split duplicate"
            );
            tokenSplitBps[tokenAddress][recipients[i]] = bps[i];
            sum += bps[i];
        }
        require(sum == BPS_BASE, "PBTokenFactory: split must sum 10000");
        address[] storage list = tokenSplitRecipients[tokenAddress];
        for (uint256 i; i < recipients.length; i++) {
            list.push(recipients[i]);
        }
        emit FeeSplitSet(tokenAddress, msg.sender, recipients, bps);
    }

    function _createToken(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        uint256 allocation,
        bytes32 presaleConfigHash
    ) internal returns (address tokenAddress) {
        require(msg.value == launchFeeWei, "PBTokenFactory: launch fee");

        PBToken token = new PBToken(
            _name,
            _symbol,
            _description,
            msg.sender,
            _imageUrl,
            _websiteUrl,
            _twitterUrl,
            _telegramUrl
        );
        tokenAddress = address(token);

        // The curve trades only its tranche; the presale tranche stays
        // in this contract's token balance, set apart by accounting.
        uint256 curveReserve = INITIAL_SUPPLY - allocation;
        uint256 k = (VIRTUAL_ETH * curveReserve);

        tokens[tokenAddress] = TokenInfo({
            tokenAddress : tokenAddress,
            creator      : msg.sender,
            ethReserve   : 0,
            tokenReserve : curveReserve,
            k            : k,
            graduationReady: false,
            graduated    : false,
            createdAt    : block.timestamp,
            presaleReserved: allocation,
            presaleSold  : 0,
            presaleClaimed: 0,
            presaleClone : address(0),
            presaleConfigHash: presaleConfigHash,
            presaleResolved: allocation == 0,
            presaleUnsoldReturned: false
        });

        allTokens.push(tokenAddress);

        launchFeesOwed += msg.value;

        emit TokenCreated(tokenAddress, msg.sender, _name, _symbol, block.timestamp);
        emit LaunchFeePaid(msg.sender, tokenAddress, msg.value);
        if (allocation > 0) {
            emit PresaleDeclared(tokenAddress, allocation, presaleConfigHash);
        }
    }

    // ─── Trading ────────────────────────────────────────────────────────────
    /**
     * @notice Buy tokens with ETH.
     * @param  tokenAddress Address of the PBToken to buy.
     * @param  minTokensOut Slippage guard — revert if fewer tokens would be received.
     */
    function buy(address tokenAddress, uint256 minTokensOut)
        external
        payable
    {
        require(msg.value > 0, "PBTokenFactory: send ETH to buy");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactory: token graduating");
        // A token with an outstanding presale does not trade: the
        // presale finishes first, then the curve opens (spec §3.5).
        // Always true for plain launches — inert there.
        require(info.presaleResolved, "PBTokenFactory: presale unresolved");

        // ── Fee deduction ──────────────────────────────────────────────────
        uint256 platformFee = (msg.value * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (msg.value * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netEth      = msg.value - platformFee - creatorFee;

        platformFeesAccrued += platformFee;

        // ── Bonding curve ──────────────────────────────────────────────────
        uint256 effectiveEth = info.ethReserve + VIRTUAL_ETH;
        uint256 newEffectiveEth = effectiveEth + netEth;
        uint256 newTokenReserve = info.k / newEffectiveEth;
        uint256 tokensOut = info.tokenReserve - newTokenReserve;

        require(tokensOut >= minTokensOut, "PBTokenFactory: slippage exceeded");
        require(tokensOut > 0, "PBTokenFactory: zero tokens out");

        // ── Update state ───────────────────────────────────────────────────
        info.ethReserve   += netEth;
        info.tokenReserve  = newTokenReserve;

        // ── Transfer tokens; accrue the creator fee (pull-based) ───────────
        PBToken(tokenAddress).factoryTransfer(msg.sender, tokensOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        // ── Price = effective_eth / token_reserve (scaled) ─────────────────
        uint256 newPrice = ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, true, msg.value, tokensOut, newPrice, block.timestamp);

        // ── Graduation check ───────────────────────────────────────────────
        if (!info.graduated && !info.graduationReady && info.ethReserve >= GRADUATION_THRESHOLD) {
            info.graduationReady = true;
            emit GraduationReady(tokenAddress, info.ethReserve, info.tokenReserve);
        }
    }

    /**
     * @notice Sell tokens for ETH.
     * @param  tokenAddress Address of the PBToken to sell.
     * @param  tokenAmount  Amount of tokens (with 18 decimals) to sell.
     * @param  minEthOut    Slippage guard — revert if less ETH would be received.
     */
    function sell(address tokenAddress, uint256 tokenAmount, uint256 minEthOut)
        external
    {
        require(tokenAmount > 0, "PBTokenFactory: zero token amount");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactory: token graduating");
        require(info.presaleResolved, "PBTokenFactory: presale unresolved");

        // ── Reclaim tokens from seller ─────────────────────────────────────
        PBToken(tokenAddress).factoryBurn(msg.sender, tokenAmount);

        // ── Bonding curve ──────────────────────────────────────────────────
        uint256 effectiveEth   = info.ethReserve + VIRTUAL_ETH;
        uint256 newTokenReserve = info.tokenReserve + tokenAmount;
        uint256 newEffectiveEth = info.k / newTokenReserve;
        uint256 grossEthOut     = effectiveEth - newEffectiveEth;

        require(grossEthOut <= info.ethReserve, "PBTokenFactory: insufficient reserve");

        // ── Fee deduction ──────────────────────────────────────────────────
        uint256 platformFee = (grossEthOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossEthOut * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netEthOut   = grossEthOut - platformFee - creatorFee;

        require(netEthOut >= minEthOut, "PBTokenFactory: slippage exceeded");

        platformFeesAccrued += platformFee;

        // ── Update state ───────────────────────────────────────────────────
        info.ethReserve   -= grossEthOut;
        info.tokenReserve  = newTokenReserve;

        // ── Transfer ETH; accrue the creator fee (pull-based) ──────────────
        payable(msg.sender).transfer(netEthOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        uint256 newPrice = ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, false, netEthOut, tokenAmount, newPrice, block.timestamp);
    }

    /**
     * @notice Release a ready token's curve reserve to an explicit recipient.
     * @dev Owner-only manual fallback: the cold owner key settles by hand and
     *      chooses the recipient. The entire operation is atomic: state is
     *      finalized before either asset is transferred.
     */
    function graduate(address tokenAddress, address payable recipient)
        external
        onlyOwner
    {
        _graduate(tokenAddress, recipient);
    }

    /**
     * @notice Release a ready token's curve reserve to the configured
     *         graduationRecipient.
     * @dev The graduator path: callable by the owner OR the configured
     *      graduator. Takes no recipient argument by design — the payout can
     *      only ever go to the owner-configured graduationRecipient (the
     *      liquidity worker), so the hot graduator key cannot redirect funds.
     */
    function graduate(address tokenAddress) external {
        require(
            msg.sender == owner || msg.sender == graduator,
            "PBTokenFactory: not authorized"
        );
        require(
            graduationRecipient != address(0),
            "PBTokenFactory: recipient not set"
        );
        _graduate(tokenAddress, payable(graduationRecipient));
    }

    function _graduate(address tokenAddress, address payable recipient) internal {
        require(recipient != address(0), "PBTokenFactory: zero recipient");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(info.graduationReady, "PBTokenFactory: not ready");
        require(!info.graduated, "PBTokenFactory: already graduated");

        uint256 ethAmount = info.ethReserve;
        uint256 tokenAmount = info.tokenReserve;
        info.ethReserve = 0;
        info.tokenReserve = 0;
        info.graduated = true;

        emit GraduationStarted(tokenAddress, recipient, ethAmount, tokenAmount);
        PBToken(tokenAddress).factoryTransfer(recipient, tokenAmount);
        (bool sent, ) = recipient.call{value: ethAmount}("");
        require(sent, "PBTokenFactory: ETH transfer failed");
        emit Graduated(tokenAddress, recipient, ethAmount, tokenAmount);
    }

    // ─── Presale (module spec §2.3) ─────────────────────────────────────
    /**
     * @notice Register a token's presale clone. Callable ONLY by the
     *         configured PBPresaleFactory, which invokes it in the same
     *         transaction that deploys and initializes the clone.
     * @dev The clone must serve this token, belong to the token's
     *      creator, and its config hash must equal the hash the creator
     *      committed at creation — the terms the creator reviewed are
     *      the terms the contract enforces. The clone's allocation must
     *      also equal the tranche this factory actually reserved at
     *      creation (PB-REV-2026-001-H-01): the config hash alone cannot
     *      bind it, because the hash is computed over whatever terms the
     *      creator chose to hash. Registration is single-clone (the
     *      presaleClone slot must be empty), so this equality is exactly
     *      the rule that the sum of registered allocations for a token
     *      never exceeds its presaleReserved. The first successful
     *      registration locks the presaleFactory pointer forever.
     */
    function registerPresale(address tokenAddress, address clone) external {
        require(
            presaleFactory != address(0) && msg.sender == presaleFactory,
            "PBTokenFactory: not presale factory"
        );
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(info.presaleReserved > 0, "PBTokenFactory: no presale declared");
        require(info.presaleClone == address(0), "PBTokenFactory: presale registered");
        require(!info.presaleResolved, "PBTokenFactory: presale resolved");
        require(
            presaleCloneCodehash != bytes32(0) && clone.codehash == presaleCloneCodehash,
            "PBTokenFactory: unapproved clone code"
        );
        require(
            IPBPresaleClone(clone).token() == tokenAddress,
            "PBTokenFactory: clone token mismatch"
        );
        require(
            IPBPresaleClone(clone).creator() == info.creator,
            "PBTokenFactory: clone creator mismatch"
        );
        require(
            IPBPresaleClone(clone).configHash() == info.presaleConfigHash,
            "PBTokenFactory: config hash mismatch"
        );
        require(
            IPBPresaleClone(clone).allocation() == info.presaleReserved,
            "PBTokenFactory: clone allocation mismatch"
        );

        info.presaleClone = clone;
        presaleFactoryLocked = true;

        emit PresaleRegistered(tokenAddress, clone, info.presaleConfigHash);
    }

    /**
     * @notice Hand a presale buyer's claimed tokens to them. Callable
     *         ONLY by the token's registered presale clone, only after
     *         the unsold remainder has returned (which is what fixes the
     *         sold amount), and never beyond that sold amount. The
     *         factory — never the clone — moves the tokens.
     */
    function claimPresaleTokens(address tokenAddress, address buyer, uint256 amount)
        external
    {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(
            info.presaleClone != address(0) && msg.sender == info.presaleClone,
            "PBTokenFactory: not presale clone"
        );
        require(info.presaleUnsoldReturned, "PBTokenFactory: presale not finalized");
        require(amount > 0, "PBTokenFactory: zero claim");
        require(
            info.presaleClaimed + amount <= info.presaleSold,
            "PBTokenFactory: claim exceeds sold"
        );
        info.presaleClaimed += amount;
        PBToken(tokenAddress).factoryTransfer(buyer, amount);
    }

    /**
     * @notice Fold a presale's unsold tokens back into the curve
     *         tranche. Callable ONLY by the token's registered clone,
     *         exactly once, at finalize (or cancel). This call fixes the
     *         sold amount (reserved − returned), grows the curve tranche
     *         before it opens, and resolves the presale so trading can
     *         begin.
     */
    function returnUnsoldToCurve(address tokenAddress, uint256 amount) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(
            info.presaleClone != address(0) && msg.sender == info.presaleClone,
            "PBTokenFactory: not presale clone"
        );
        require(!info.presaleUnsoldReturned, "PBTokenFactory: unsold already returned");
        require(amount <= info.presaleReserved, "PBTokenFactory: return exceeds reserved");

        info.presaleSold = info.presaleReserved - amount;
        info.presaleReserved = info.presaleSold;
        info.tokenReserve += amount;
        // The curve has not traded yet (it is gated on presaleResolved),
        // so recompute k on the post-return reserve: the curve from here
        // behaves exactly as if the launch's allocation had been the
        // sold amount all along — and a fully-returned (failed/lapsed)
        // presale's curve is identical to a plain launch's (spec §1.4).
        info.k = VIRTUAL_ETH * info.tokenReserve;
        info.presaleUnsoldReturned = true;
        info.presaleResolved = true;

        emit PresaleUnsoldReturned(tokenAddress, amount, info.presaleSold);
    }

    /**
     * @notice Fold an unregistered presale's full tranche back into the
     *         curve. Permissionless: if no clone has registered within
     *         PRESALE_REGISTRATION_WINDOW of creation, the launch
     *         resolves as a plain launch instead of stranding in limbo.
     */
    function lapsePresale(address tokenAddress) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(info.presaleReserved > 0, "PBTokenFactory: no presale declared");
        require(info.presaleClone == address(0), "PBTokenFactory: presale registered");
        require(!info.presaleResolved, "PBTokenFactory: presale resolved");
        require(
            block.timestamp >= info.createdAt + PRESALE_REGISTRATION_WINDOW,
            "PBTokenFactory: registration window open"
        );

        uint256 amount = info.presaleReserved;
        info.presaleReserved = 0;
        info.tokenReserve += amount;
        info.k = VIRTUAL_ETH * info.tokenReserve; // untraded curve: see returnUnsoldToCurve
        info.presaleResolved = true;

        emit PresaleLapsed(tokenAddress, amount);
    }

    // ─── Presale views ───────────────────────────────────────────────────
    /// @notice The creator of a token (address(0) for unknown tokens).
    function tokenCreator(address tokenAddress) external view returns (address) {
        return tokens[tokenAddress].creator;
    }

    /// @notice The presale config hash committed at creation (zero for
    ///         plain launches and unknown tokens).
    function presaleConfigHashOf(address tokenAddress) external view returns (bytes32) {
        return tokens[tokenAddress].presaleConfigHash;
    }

    /// @notice The token's presaleReserved field: the tranche reserved
    ///         at creation before registration (zero for plain launches
    ///         and unknown tokens); after finalize it reads presaleSold,
    ///         and after lapse/cancel it reads 0 (the field's documented
    ///         dual meaning). Read by PBPresaleFactory as a
    ///         defense-in-depth allocation check before registration —
    ///         the only point it is consumed (PB-REV-2026-001-H-01).
    function presaleReservedOf(address tokenAddress) external view returns (uint256) {
        return tokens[tokenAddress].presaleReserved;
    }

    /// @notice Whether a token has fully graduated (the presale
    ///         raise-release trigger reads this).
    function isGraduated(address tokenAddress) external view returns (bool) {
        return tokens[tokenAddress].graduated;
    }

    // ─── Price Quotes ────────────────────────────────────────────────────────
    /**
     * @notice Estimate tokens received for a given ETH input (after fees).
     */
    function getBuyQuote(address tokenAddress, uint256 ethIn)
        external view returns (uint256 tokensOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated || !info.presaleResolved) {
            return (0, 0);
        }

        uint256 platformFee = (ethIn * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (ethIn * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netEth      = ethIn - platformFee - creatorFee;

        uint256 effectiveEth    = info.ethReserve + VIRTUAL_ETH;
        uint256 newEffectiveEth = effectiveEth + netEth;
        uint256 newTokenReserve = info.k / newEffectiveEth;
        tokensOut               = info.tokenReserve - newTokenReserve;

        // Mid-price after buy
        pricePerToken = (newEffectiveEth * 1e18) / newTokenReserve;
    }

    /**
     * @notice Estimate ETH received for selling a given token amount (after fees).
     */
    function getSellQuote(address tokenAddress, uint256 tokenAmount)
        external view returns (uint256 ethOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated || !info.presaleResolved) {
            return (0, 0);
        }

        uint256 effectiveEth    = info.ethReserve + VIRTUAL_ETH;
        uint256 newTokenReserve = info.tokenReserve + tokenAmount;
        uint256 newEffectiveEth = info.k / newTokenReserve;
        uint256 grossEthOut     = effectiveEth - newEffectiveEth;

        uint256 platformFee = (grossEthOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossEthOut * CREATOR_FEE_BPS)  / BPS_BASE;
        ethOut              = grossEthOut - platformFee - creatorFee;

        // Mid-price after sell
        pricePerToken = (newEffectiveEth * 1e18) / newTokenReserve;
    }

    /**
     * @notice Current spot price of a token in wei (ETH per token × 1e18).
     */
    function getSpotPrice(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0)) return 0;
        return ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;
    }

    /**
     * @notice Progress toward graduation (0–100, where 100 = graduated).
     */
    function getGraduationProgress(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.graduated || info.graduationReady) return 100;
        if (info.ethReserve == 0) return 0;
        uint256 progress = (info.ethReserve * 100) / GRADUATION_THRESHOLD;
        return progress > 100 ? 100 : progress;
    }

    // ─── Admin ───────────────────────────────────────────────────────────────
    function withdrawPlatformFees() external onlyOwner {
        uint256 amount = platformFeesAccrued;
        platformFeesAccrued = 0;
        payable(owner).transfer(amount);
    }

    /**
     * @notice Set the exact ETH amount createToken requires (the flat $1
     *         launch fee, kept ≈ $1 by the owner). Owner only.
     * @dev Applies to FUTURE launches only: creation reads the current
     *      value, so a launch already broadcast is never repriced. 0
     *      disables the fee (testnet convenience); mainnet launches with
     *      the fee set ≈ $1 (W6 arm checklist verifies the on-chain value).
     */
    function setLaunchFeeWei(uint256 newLaunchFeeWei) external onlyOwner {
        emit LaunchFeeUpdated(launchFeeWei, newLaunchFeeWei);
        launchFeeWei = newLaunchFeeWei;
    }

    /**
     * @notice Claim the launch fees accrued from token creations. Owner only.
     * @dev Pull-based, same discipline as claimCreatorFees: the balance is
     *      zeroed before the send; if the send fails the claim reverts and
     *      the accrual stays intact.
     */
    function claimLaunchFees() external onlyOwner {
        uint256 amount = launchFeesOwed;
        require(amount > 0, "PBTokenFactory: no launch fees");
        launchFeesOwed = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactory: launch fee claim failed");
        emit LaunchFeesClaimed(msg.sender, amount);
    }

    /**
     * @notice Set the PBPresaleFactory allowed to register presale
     *         clones. Owner only.
     * @dev One-way discipline: once the first presale registers, the
     *      pointer locks forever (presaleFactoryLocked) and this setter
     *      reverts — the registration authority can never be swapped
     *      underneath live presales.
     */
    function setPresaleFactory(address newPresaleFactory) external onlyOwner {
        require(!presaleFactoryLocked, "PBTokenFactory: presale factory locked");
        emit PresaleFactoryUpdated(presaleFactory, newPresaleFactory);
        presaleFactory = newPresaleFactory;
    }

    /**
     * @notice Approve the presale clone code: keccak256 of the EIP-1167
     *         minimal-proxy runtime for the genuine PBPresale
     *         implementation the presale factory deploys. Owner only;
     *         freezes with the presaleFactory pointer once the first
     *         presale registers.
     */
    function setPresaleCloneCodehash(bytes32 codehash) external onlyOwner {
        require(!presaleFactoryLocked, "PBTokenFactory: presale factory locked");
        presaleCloneCodehash = codehash;
    }

    /**
     * @notice Set (or clear, with address(0)) the graduator role. Owner only.
     * @dev The graduator may call the no-argument graduate() — nothing else.
     */
    function setGraduator(address newGraduator) external onlyOwner {
        emit GraduatorUpdated(graduator, newGraduator);
        graduator = newGraduator;
    }

    /**
     * @notice Set the payout address used by the graduator graduation path
     *         (the liquidity worker). Owner only.
     */
    function setGraduationRecipient(address newRecipient) external onlyOwner {
        require(newRecipient != address(0), "PBTokenFactory: zero address");
        emit GraduationRecipientUpdated(graduationRecipient, newRecipient);
        graduationRecipient = newRecipient;
    }

    /**
     * @notice Claim the creator fees accrued for one of your tokens.
     * @dev Pull-based: fees accrued in the factory on every buy/sell, so
     *      trading never depends on the creator address being able to
     *      receive ETH. The balance is zeroed before the send; if the send
     *      fails the claim reverts and the accrual stays intact.
     */
    function claimCreatorFees(address tokenAddress) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        require(
            tokenSplitRecipients[tokenAddress].length == 0,
            "PBTokenFactory: token has fee split"
        );
        require(msg.sender == info.creator, "PBTokenFactory: not creator");
        uint256 amount = creatorFeesOwed[tokenAddress];
        require(amount > 0, "PBTokenFactory: no fees to claim");
        creatorFeesOwed[tokenAddress] = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactory: fee claim failed");
        emit CreatorFeesClaimed(tokenAddress, msg.sender, amount);
    }

    /**
     * @notice Claim one split recipient's share of a token's creator
     *         fees. Pull-based per recipient: each share = floor(total
     *         accrued × bps / 10000) minus already claimed by this
     *         recipient. State updates before the send (same discipline
     *         as claimCreatorFees); a failing send reverts and the
     *         share stays claimable. Dust from integer division stays
     *         pooled and compounds into later claims.
     */
    function claimCreatorFeeShare(address tokenAddress) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactory: unknown token");
        uint256 bps = tokenSplitBps[tokenAddress][msg.sender];
        require(bps > 0, "PBTokenFactory: not a split recipient");
        uint256 totalAccrued =
            creatorFeesOwed[tokenAddress] + tokenSplitTotalClaimed[tokenAddress];
        uint256 owed = (totalAccrued * bps) / BPS_BASE;
        uint256 claimed = tokenSplitClaimed[tokenAddress][msg.sender];
        require(owed > claimed, "PBTokenFactory: no share to claim");
        uint256 amount = owed - claimed;
        tokenSplitClaimed[tokenAddress][msg.sender] = owed;
        tokenSplitTotalClaimed[tokenAddress] += amount;
        creatorFeesOwed[tokenAddress] -= amount;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactory: fee share claim failed");
        emit CreatorFeeShareClaimed(tokenAddress, msg.sender, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "PBTokenFactory: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function totalTokens() external view returns (uint256) {
        return allTokens.length;
    }

    receive() external payable {}
}
