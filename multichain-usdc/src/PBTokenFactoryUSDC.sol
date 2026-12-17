// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PBToken.sol";

interface IERC20Quote {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

/**
 * @title INonfungiblePositionManagerMinimal
 * @notice The slice of Uniswap V3's NonfungiblePositionManager the factory
 *         uses at graduation: pool creation/initialization, position mint,
 *         and NFT transfer (for the permanent burn). Identical interface to
 *         the one PBTokenFactoryV2 uses — the pair is (token, USDC)
 *         instead of (token, WETH), so no wrapping step exists.
 */
interface INonfungiblePositionManagerMinimal {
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

    function createAndInitializePoolIfNecessary(
        address token0,
        address token1,
        uint24 fee,
        uint160 sqrtPriceX96
    ) external payable returns (address pool);

    function mint(MintParams calldata params)
        external
        payable
        returns (
            uint256 tokenId,
            uint128 liquidity,
            uint256 amount0,
            uint256 amount1
        );

    function transferFrom(address from, address to, uint256 tokenId) external;
    function ownerOf(uint256 tokenId) external view returns (address);
}

/**
 * @title PBTokenFactoryUSDC
 * @notice PoorBoyAI LaunchPad factory — multi-chain USDC variant.
 *         Adapted from our own PBTokenFactoryV2 (same curve, same fees,
 *         same atomic graduation with the LP position burned forever,
 *         same anti-swarm launch guards, same pull-based claims). The
 *         one design change: the bonding curve is denominated in an
 *         ERC-20 quote asset (USDC) instead of the chain's native coin.
 *
 * WHY: USDC exists on every EVM chain we would ever deploy to, so one
 * factory design serves all of them with per-chain CONFIG only — the
 * USDC address, the Uniswap V3 position manager, and the (USDC-sized)
 * graduation terms are constructor arguments, never code branches.
 * Prices stop swinging with the chain's native coin, creators graduate
 * into a TOKEN/USDC pool, and every fee lands in USDC, matching the
 * platform's USDC revenue world.
 *
 * QUOTE-ASSET HANDLING (the part that is NOT a rename):
 *   - Buys pull USDC with transferFrom and verify the received amount
 *     equals the requested amount (fail-closed against fee-on-transfer
 *     or otherwise misbehaving quote tokens).
 *   - Sells and every claim pay USDC out with checked transfers.
 *   - All public entry points that move the quote asset are behind a
 *     reentrancy latch (ERC-20 callbacks do not exist for USDC, but the
 *     latch costs nothing and keeps the invariant local).
 *   - Buyers/sellers must approve this factory on USDC first — the
 *     standard ERC-20 allowance flow replaces msg.value.
 *
 * GRADUATION TERMS (production scale, USDC — see the phase-1 report):
 *   The ETH factory's v2 terms (derived 2026-11-16 at ETH $1,829.71:
 *   threshold 6.9327 ETH, pool seed 4.2 ETH, virtual 1.073 ETH, creator
 *   share ≈ $5,000) translate to round USDC numbers with the same
 *   shape: VIRTUAL_USDC 2,000 · POOL_SEED_USDC 7,500 ·
 *   GRADUATION_THRESHOLD_USDC 12,500 (seed fixed first; the creator
 *   share is the ≈5,000 remainder). Testnets deploy the identical
 *   contract at reduced scale through the same constructor.
 *
 * LAUNCH FEE: flat, in USDC (launchFeeUsdc raw units; production
 * intent is 1 USDC — the same ≈$1 anti-junk charge as the ETH
 * factory's launchFeeWei — owner-set, 0 disables).
 *
 * PRESALES: not wired in this variant (the v2 factory has no presale
 * hooks either; the ETH presale stack is a separate module). Scoped
 * as phase-2 work in the phase-1 report.
 */
contract PBTokenFactoryUSDC {
    // ─── Constants ──────────────────────────────────────────────────────────
    uint256 public constant INITIAL_SUPPLY   = 1_000_000_000 * 10 ** 18; // 1B tokens
    uint256 public constant PLATFORM_FEE_BPS = 100;   // 1.00%
    uint256 public constant CREATOR_FEE_BPS  = 50;    // 0.50%
    uint256 public constant BPS_BASE         = 10_000;

    // Uniswap V3 pool fee tier for graduated pools (1.00%, as v1/v2).
    uint24 public constant POOL_FEE_TIER = 10_000;
    // Full-range ticks for the 1% tier (tick spacing 200).
    int24 public constant TICK_LOWER = -887_200;
    int24 public constant TICK_UPPER = 887_200;
    // Graduation mints tolerate at most 1% placement slippage (house
    // discipline from v1/v2): a mint that cannot place ≥99% of the seed
    // side reverts the whole graduation instead of seeding a thinner pool.
    uint256 public constant MINT_SLIPPAGE_BPS = 100;
    // The burn address: LP position NFTs are transferred here at
    // graduation. Nothing can ever move them out again.
    address public constant LP_BURN_ADDRESS =
        0x000000000000000000000000000000000000dEaD;

    // ─── Per-chain config (constructor-set, immutable, on-chain readable) ──
    // Everything chain-specific is here: the quote asset (USDC on the
    // deployment chain), the chain's Uniswap V3 position manager, and the
    // USDC-denominated graduation terms. A deployment passes its scale
    // explicitly; testnets run the identical code at reduced scale.
    address public immutable USDC;
    uint8   public immutable QUOTE_DECIMALS;
    address public immutable POSITION_MANAGER;
    uint256 public immutable GRADUATION_THRESHOLD; // in USDC raw units
    uint256 public immutable POOL_SEED;            // in USDC raw units
    uint256 public immutable VIRTUAL_QUOTE;        // in USDC raw units

    // ─── State ──────────────────────────────────────────────────────────────
    address public owner;
    uint256 public platformFeesAccrued; // USDC raw units

    // Launch fee in USDC (exact amount createToken pulls; pull-based claim).
    uint256 public launchFeeUsdc;
    uint256 public launchFeesOwed;

    // Pull-based creator trading fees: token → USDC owed.
    mapping(address => uint256) public creatorFeesOwed;
    // Pull-based creator graduation payouts: token → USDC owed.
    mapping(address => uint256) public creatorGraduationOwed;

    // Anti-swarm guard accounting (as v2): token → buyer → tokens bought
    // on the curve while guards were active / last buy timestamp.
    mapping(address => mapping(address => uint256)) public guardBought;
    mapping(address => mapping(address => uint256)) public lastBuyAt;

    struct TokenInfo {
        address tokenAddress;
        address creator;
        uint256 quoteReserve;      // real USDC in the curve (raw units)
        uint256 tokenReserve;      // tokens left on the curve
        uint256 k;                 // constant product (set at creation)
        bool    graduationReady;   // threshold reached; trading is paused
        bool    graduated;
        uint256 createdAt;
        // ── Anti-swarm guards (all zero = off for plain launches)
        uint256 guardMaxWalletBps;    // cap on curve-bought share of supply
        uint256 guardCooldownSeconds; // min seconds between a wallet's buys
        uint256 guardUntilReserve;    // guards lapse at this reserve level
        // ── Graduation outcome
        address graduatedPool;
        uint256 graduatedPositionId;
    }

    mapping(address => TokenInfo) public tokens;
    address[] public allTokens;

    // Reentrancy latch for every quote-moving entry point, and for the
    // graduation sequence (external calls to the position manager).
    bool private _locked;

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
        uint256 quoteAmount, // buys: gross USDC pulled in (before fees);
                             // sells: net USDC paid out (after fees)
        uint256 tokenAmount,
        uint256 newPrice,    // USDC raw units per whole token, × 1e18
        uint256 timestamp
    );
    event GraduationReady(
        address indexed tokenAddress,
        uint256 quoteReserve,
        uint256 tokenReserve
    );
    event GuardsSet(
        address indexed tokenAddress,
        uint256 maxWalletBps,
        uint256 cooldownSeconds,
        uint256 guardUntilReserve
    );
    event Graduated(
        address indexed tokenAddress,
        address indexed pool,
        uint256 positionId,
        uint256 quoteReserve,
        uint256 seedDesired,
        uint256 seedUsed,
        uint256 tokenAmount,
        uint256 creatorShare
    );
    event GraduationPayoutClaimed(
        address indexed tokenAddress,
        address indexed creator,
        uint256 amount
    );
    event CreatorFeesClaimed(
        address indexed tokenAddress,
        address indexed creator,
        uint256 amount
    );
    event OwnershipTransferred(address indexed previous, address indexed next);
    event LaunchFeeUpdated(uint256 previous, uint256 next);
    event LaunchFeePaid(
        address indexed creator,
        address indexed tokenAddress,
        uint256 amount
    );
    event LaunchFeesClaimed(address indexed owner, uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "PBTokenFactoryUSDC: not owner");
        _;
    }

    modifier nonReentrant() {
        require(!_locked, "PBTokenFactoryUSDC: reentrant call");
        _locked = true;
        _;
        _locked = false;
    }

    // ─── Constructor ────────────────────────────────────────────────────────
    /**
     * @param usdc                 USDC (quote asset) address on this chain.
     * @param positionManager      Uniswap V3 NonfungiblePositionManager.
     * @param graduationThreshold  Real-reserve USDC (raw) at which a token graduates.
     * @param poolSeed             Exact USDC (raw) that seeds the graduated pool.
     * @param virtualQuote         Virtual USDC (raw) offset of the bonding curve.
     */
    constructor(
        address usdc,
        address positionManager,
        uint256 graduationThreshold,
        uint256 poolSeed,
        uint256 virtualQuote
    ) {
        require(usdc != address(0), "PBTokenFactoryUSDC: zero USDC");
        require(positionManager != address(0), "PBTokenFactoryUSDC: zero manager");
        require(poolSeed > 0, "PBTokenFactoryUSDC: zero seed");
        require(
            graduationThreshold > poolSeed,
            "PBTokenFactoryUSDC: threshold must exceed seed"
        );
        require(virtualQuote > 0, "PBTokenFactoryUSDC: zero virtual");
        owner = msg.sender;
        USDC = usdc;
        QUOTE_DECIMALS = IERC20Quote(usdc).decimals();
        POSITION_MANAGER = positionManager;
        GRADUATION_THRESHOLD = graduationThreshold;
        POOL_SEED = poolSeed;
        VIRTUAL_QUOTE = virtualQuote;
    }

    // ─── Checked ERC-20 moves (our own SafeERC20-equivalent) ───────────────
    /// @dev Accepts a true return or empty returndata (legacy tokens);
    ///      reverts on false or on a failed call. USDC returns true.
    function _callChecked(
        address token,
        bytes memory payload,
        string memory errMsg
    ) internal {
        (bool ok, bytes memory ret) = token.call(payload);
        require(
            ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool)))),
            errMsg
        );
    }

    function _pullQuote(address from, uint256 amount) internal {
        uint256 before = IERC20Quote(USDC).balanceOf(address(this));
        _callChecked(
            USDC,
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, address(this), amount),
            "PBTokenFactoryUSDC: quote pull failed"
        );
        require(
            IERC20Quote(USDC).balanceOf(address(this)) - before == amount,
            "PBTokenFactoryUSDC: quote pull short"
        );
    }

    function _pushQuote(address to, uint256 amount) internal {
        _callChecked(
            USDC,
            abi.encodeWithSignature("transfer(address,uint256)", to, amount),
            "PBTokenFactoryUSDC: quote push failed"
        );
    }

    function _approveQuote(address spender, uint256 amount) internal {
        _callChecked(
            USDC,
            abi.encodeWithSignature("approve(address,uint256)", spender, amount),
            "PBTokenFactoryUSDC: quote approve failed"
        );
    }

    // ─── Token Creation ─────────────────────────────────────────────────────
    /**
     * @notice Deploy a new coin on the bonding curve. If launchFeeUsdc
     *         is set, the exact fee is pulled from the creator's USDC
     *         allowance (the flat ≈$1 launch fee; 0 while disabled).
     *         The fee accrues pull-based.
     */
    function createToken(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl
    ) external nonReentrant returns (address tokenAddress) {
        return _createToken(
            _name, _symbol, _description, _imageUrl, _websiteUrl,
            _twitterUrl, _telegramUrl, 0, 0, 0
        );
    }

    /**
     * @notice Deploy a new coin with creator-set anti-swarm launch guards
     *         (semantics identical to PBTokenFactoryV2: guards bind curve
     *         buys only, are not a holding cap, and never block sells).
     * @param maxWalletBps    Max share of the 1B supply (bps) one wallet
     *                        may accumulate via curve buys while guards
     *                        are active. 0 = no cap.
     * @param cooldownSeconds Min seconds between one wallet's buys while
     *                        guards are active. 0 = no cooldown.
     * @param guardUntilReserve Guards lapse once quoteReserve reaches
     *                        this level (must be ≤ GRADUATION_THRESHOLD).
     *                        0 with any guard on = lapse at half threshold.
     */
    function createTokenWithGuards(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        uint256 maxWalletBps,
        uint256 cooldownSeconds,
        uint256 guardUntilReserve
    ) external nonReentrant returns (address tokenAddress) {
        require(maxWalletBps <= BPS_BASE, "PBTokenFactoryUSDC: cap over 100%");
        require(
            guardUntilReserve <= GRADUATION_THRESHOLD,
            "PBTokenFactoryUSDC: guard window past threshold"
        );
        uint256 until = guardUntilReserve;
        if (until == 0 && (maxWalletBps > 0 || cooldownSeconds > 0)) {
            until = GRADUATION_THRESHOLD / 2;
        }
        tokenAddress = _createToken(
            _name, _symbol, _description, _imageUrl, _websiteUrl,
            _twitterUrl, _telegramUrl, maxWalletBps, cooldownSeconds, until
        );
        emit GuardsSet(tokenAddress, maxWalletBps, cooldownSeconds, until);
    }

    function _createToken(
        string calldata _name,
        string calldata _symbol,
        string calldata _description,
        string calldata _imageUrl,
        string calldata _websiteUrl,
        string calldata _twitterUrl,
        string calldata _telegramUrl,
        uint256 maxWalletBps,
        uint256 cooldownSeconds,
        uint256 guardUntilReserve
    ) internal returns (address tokenAddress) {
        uint256 fee = launchFeeUsdc;
        if (fee > 0) {
            _pullQuote(msg.sender, fee);
            launchFeesOwed += fee;
        }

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

        tokens[tokenAddress] = TokenInfo({
            tokenAddress : tokenAddress,
            creator      : msg.sender,
            quoteReserve : 0,
            tokenReserve : INITIAL_SUPPLY,
            k            : VIRTUAL_QUOTE * INITIAL_SUPPLY,
            graduationReady: false,
            graduated    : false,
            createdAt    : block.timestamp,
            guardMaxWalletBps: maxWalletBps,
            guardCooldownSeconds: cooldownSeconds,
            guardUntilReserve: guardUntilReserve,
            graduatedPool: address(0),
            graduatedPositionId: 0
        });

        allTokens.push(tokenAddress);

        emit TokenCreated(tokenAddress, msg.sender, _name, _symbol, block.timestamp);
        if (fee > 0) {
            emit LaunchFeePaid(msg.sender, tokenAddress, fee);
        }
    }

    // ─── Trading ────────────────────────────────────────────────────────────
    /**
     * @notice Buy tokens with USDC. Approve this factory on USDC first.
     * @param  tokenAddress Address of the PBToken to buy.
     * @param  usdcIn       Gross USDC to spend (fees are deducted from it).
     * @param  minTokensOut Slippage guard — revert if fewer tokens would be received.
     */
    function buy(address tokenAddress, uint256 usdcIn, uint256 minTokensOut)
        external
        nonReentrant
    {
        require(usdcIn > 0, "PBTokenFactoryUSDC: zero USDC in");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryUSDC: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactoryUSDC: token graduating");

        // Guards are evaluated against the reserve level this buy starts
        // from: once the reserve has reached guardUntilReserve the launch
        // window is over and buys are unguarded.
        bool guardsActive =
            info.guardUntilReserve > 0 && info.quoteReserve < info.guardUntilReserve;
        if (guardsActive && info.guardCooldownSeconds > 0) {
            require(
                block.timestamp >=
                    lastBuyAt[tokenAddress][msg.sender] + info.guardCooldownSeconds,
                "PBTokenFactoryUSDC: buy cooldown"
            );
        }

        // ── Pull the quote asset in (verified amount) ──────────────────────
        _pullQuote(msg.sender, usdcIn);

        // ── Fee deduction ──────────────────────────────────────────────────
        uint256 platformFee = (usdcIn * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (usdcIn * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netQuote    = usdcIn - platformFee - creatorFee;

        platformFeesAccrued += platformFee;

        // ── Bonding curve ──────────────────────────────────────────────────
        uint256 effectiveQuote = info.quoteReserve + VIRTUAL_QUOTE;
        uint256 newEffectiveQuote = effectiveQuote + netQuote;
        uint256 newTokenReserve = info.k / newEffectiveQuote;
        uint256 tokensOut = info.tokenReserve - newTokenReserve;

        require(tokensOut >= minTokensOut, "PBTokenFactoryUSDC: slippage exceeded");
        require(tokensOut > 0, "PBTokenFactoryUSDC: zero tokens out");

        if (guardsActive) {
            if (info.guardMaxWalletBps > 0) {
                uint256 cap = (INITIAL_SUPPLY * info.guardMaxWalletBps) / BPS_BASE;
                require(
                    guardBought[tokenAddress][msg.sender] + tokensOut <= cap,
                    "PBTokenFactoryUSDC: wallet cap"
                );
            }
            guardBought[tokenAddress][msg.sender] += tokensOut;
            lastBuyAt[tokenAddress][msg.sender] = block.timestamp;
        }

        // ── Update state ───────────────────────────────────────────────────
        info.quoteReserve += netQuote;
        info.tokenReserve  = newTokenReserve;

        // ── Transfer tokens; accrue the creator fee (pull-based) ───────────
        PBToken(tokenAddress).factoryTransfer(msg.sender, tokensOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        uint256 newPrice = ((info.quoteReserve + VIRTUAL_QUOTE) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, true, usdcIn, tokensOut, newPrice, block.timestamp);

        // ── Graduation check ───────────────────────────────────────────────
        if (!info.graduated && !info.graduationReady && info.quoteReserve >= GRADUATION_THRESHOLD) {
            info.graduationReady = true;
            emit GraduationReady(tokenAddress, info.quoteReserve, info.tokenReserve);
        }
    }

    /**
     * @notice Sell tokens for USDC. Guards never block sells.
     */
    function sell(address tokenAddress, uint256 tokenAmount, uint256 minUsdcOut)
        external
        nonReentrant
    {
        require(tokenAmount > 0, "PBTokenFactoryUSDC: zero token amount");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryUSDC: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactoryUSDC: token graduating");

        PBToken(tokenAddress).factoryBurn(msg.sender, tokenAmount);

        uint256 effectiveQuote    = info.quoteReserve + VIRTUAL_QUOTE;
        uint256 newTokenReserve   = info.tokenReserve + tokenAmount;
        uint256 newEffectiveQuote = info.k / newTokenReserve;
        uint256 grossQuoteOut     = effectiveQuote - newEffectiveQuote;

        require(grossQuoteOut <= info.quoteReserve, "PBTokenFactoryUSDC: insufficient reserve");

        uint256 platformFee = (grossQuoteOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossQuoteOut * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netQuoteOut = grossQuoteOut - platformFee - creatorFee;

        require(netQuoteOut >= minUsdcOut, "PBTokenFactoryUSDC: slippage exceeded");

        platformFeesAccrued += platformFee;

        info.quoteReserve -= grossQuoteOut;
        info.tokenReserve  = newTokenReserve;

        _pushQuote(msg.sender, netQuoteOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        uint256 newPrice = ((info.quoteReserve + VIRTUAL_QUOTE) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, false, netQuoteOut, tokenAmount, newPrice, block.timestamp);
    }

    // ─── Graduation (permissionless, self-contained) ────────────────────────
    /**
     * @notice Graduate a ready token: seed its Uniswap V3 TOKEN/USDC pool
     *         with POOL_SEED USDC + all remaining curve tokens, burn the
     *         LP position NFT forever, and accrue the rest of the reserve
     *         as the creator's pull-based graduation payout (in USDC).
     * @dev    Callable by ANYONE once the token is graduation-ready — no
     *         role, no runner, no discretion: the split is fixed by the
     *         immutable terms above. State is finalized before any
     *         external call; a mint that cannot place ≥99% of the seed
     *         side reverts the whole graduation (retryable) rather than
     *         seeding a thinner pool. Identical discipline to v2 — the
     *         only differences are the quote asset and the absence of a
     *         WETH wrap/unwrap step.
     */
    function graduate(address tokenAddress) external nonReentrant {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryUSDC: unknown token");
        require(info.graduationReady, "PBTokenFactoryUSDC: not ready");
        require(!info.graduated, "PBTokenFactoryUSDC: already graduated");

        uint256 reserve = info.quoteReserve;
        uint256 tokenAmount = info.tokenReserve;
        uint256 seed = POOL_SEED;

        // ── Effects first ──────────────────────────────────────────────────
        info.quoteReserve = 0;
        info.tokenReserve = 0;
        info.graduated = true;

        // ── Seed the pool ──────────────────────────────────────────────────
        bool tokenIsToken0 = tokenAddress < USDC;
        address token0 = tokenIsToken0 ? tokenAddress : USDC;
        address token1 = tokenIsToken0 ? USDC : tokenAddress;
        uint256 amount0Desired = tokenIsToken0 ? tokenAmount : seed;
        uint256 amount1Desired = tokenIsToken0 ? seed : tokenAmount;
        uint160 sqrtPrice = _sqrtPriceX96(tokenIsToken0, seed, tokenAmount);

        _approveQuote(POSITION_MANAGER, seed);
        require(
            IERC20Quote(tokenAddress).approve(POSITION_MANAGER, tokenAmount),
            "PBTokenFactoryUSDC: token approve failed"
        );

        INonfungiblePositionManagerMinimal pm =
            INonfungiblePositionManagerMinimal(POSITION_MANAGER);
        address pool = pm.createAndInitializePoolIfNecessary(
            token0, token1, POOL_FEE_TIER, sqrtPrice
        );
        (uint256 positionId, , uint256 amount0Used, uint256 amount1Used) = pm.mint(
            INonfungiblePositionManagerMinimal.MintParams({
                token0: token0,
                token1: token1,
                fee: POOL_FEE_TIER,
                tickLower: TICK_LOWER,
                tickUpper: TICK_UPPER,
                amount0Desired: amount0Desired,
                amount1Desired: amount1Desired,
                amount0Min: (amount0Desired * (BPS_BASE - MINT_SLIPPAGE_BPS)) / BPS_BASE,
                amount1Min: (amount1Desired * (BPS_BASE - MINT_SLIPPAGE_BPS)) / BPS_BASE,
                recipient: address(this),
                deadline: block.timestamp
            })
        );
        uint256 seedUsed = tokenIsToken0 ? amount1Used : amount0Used;

        // Zero the allowances again — the seed is placed; nothing further
        // may be pulled from this factory by the manager.
        _approveQuote(POSITION_MANAGER, 0);
        require(
            IERC20Quote(tokenAddress).approve(POSITION_MANAGER, 0),
            "PBTokenFactoryUSDC: token approve reset failed"
        );

        // ── Burn the LP forever ────────────────────────────────────────────
        pm.transferFrom(address(this), LP_BURN_ADDRESS, positionId);

        // ── Creator payout: the remainder of the reserve, pull-based ──────
        // Every reserve unit is now either in the pool (seedUsed) or owed
        // to the creator — the seed allocation was fixed first and the
        // creator is never paid out of it. Any unplaced seed dust stays
        // in this contract's USDC balance and is covered by this amount.
        uint256 creatorShare = reserve - seedUsed;
        creatorGraduationOwed[tokenAddress] += creatorShare;

        info.graduatedPool = pool;
        info.graduatedPositionId = positionId;

        emit Graduated(
            tokenAddress, pool, positionId, reserve, seed, seedUsed,
            tokenAmount, creatorShare
        );
    }

    /**
     * @notice Claim the graduation payout for one of your tokens (USDC).
     * @dev    Pull-based: the balance is zeroed before the send; a failed
     *         send reverts the claim and the payout stays claimable.
     *         Pays only the token's recorded creator.
     */
    function claimGraduationPayout(address tokenAddress) external nonReentrant {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryUSDC: unknown token");
        require(msg.sender == info.creator, "PBTokenFactoryUSDC: not creator");
        uint256 amount = creatorGraduationOwed[tokenAddress];
        require(amount > 0, "PBTokenFactoryUSDC: no payout to claim");
        creatorGraduationOwed[tokenAddress] = 0;
        _pushQuote(msg.sender, amount);
        emit GraduationPayoutClaimed(tokenAddress, msg.sender, amount);
    }

    // ─── Views ──────────────────────────────────────────────────────────────
    function tokenCreator(address tokenAddress) external view returns (address) {
        return tokens[tokenAddress].creator;
    }

    function isGraduated(address tokenAddress) external view returns (bool) {
        return tokens[tokenAddress].graduated;
    }

    function getBuyQuote(address tokenAddress, uint256 usdcIn)
        external view returns (uint256 tokensOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated) {
            return (0, 0);
        }
        uint256 platformFee = (usdcIn * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (usdcIn * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netQuote    = usdcIn - platformFee - creatorFee;

        uint256 effectiveQuote    = info.quoteReserve + VIRTUAL_QUOTE;
        uint256 newEffectiveQuote = effectiveQuote + netQuote;
        uint256 newTokenReserve   = info.k / newEffectiveQuote;
        tokensOut                 = info.tokenReserve - newTokenReserve;
        pricePerToken = (newEffectiveQuote * 1e18) / newTokenReserve;
    }

    function getSellQuote(address tokenAddress, uint256 tokenAmount)
        external view returns (uint256 usdcOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated) {
            return (0, 0);
        }
        uint256 effectiveQuote    = info.quoteReserve + VIRTUAL_QUOTE;
        uint256 newTokenReserve   = info.tokenReserve + tokenAmount;
        uint256 newEffectiveQuote = info.k / newTokenReserve;
        uint256 grossQuoteOut     = effectiveQuote - newEffectiveQuote;

        uint256 platformFee = (grossQuoteOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossQuoteOut * CREATOR_FEE_BPS)  / BPS_BASE;
        usdcOut             = grossQuoteOut - platformFee - creatorFee;
        pricePerToken = (newEffectiveQuote * 1e18) / newTokenReserve;
    }

    /// @notice Spot price: USDC raw units per whole token, scaled ×1e18
    ///         (divide by 1e18, then by 10^QUOTE_DECIMALS for USD/token).
    function getSpotPrice(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0)) return 0;
        return ((info.quoteReserve + VIRTUAL_QUOTE) * 1e18) / info.tokenReserve;
    }

    function getGraduationProgress(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.graduated || info.graduationReady) return 100;
        if (info.quoteReserve == 0) return 0;
        uint256 progress = (info.quoteReserve * 100) / GRADUATION_THRESHOLD;
        return progress > 100 ? 100 : progress;
    }

    function totalTokens() external view returns (uint256) {
        return allTokens.length;
    }

    // ─── Admin (no graduation powers exist to hold) ─────────────────────────
    function withdrawPlatformFees() external onlyOwner nonReentrant {
        uint256 amount = platformFeesAccrued;
        require(amount > 0, "PBTokenFactoryUSDC: no platform fees");
        platformFeesAccrued = 0;
        _pushQuote(owner, amount);
    }

    function setLaunchFeeUsdc(uint256 newLaunchFeeUsdc) external onlyOwner {
        emit LaunchFeeUpdated(launchFeeUsdc, newLaunchFeeUsdc);
        launchFeeUsdc = newLaunchFeeUsdc;
    }

    function claimLaunchFees() external onlyOwner nonReentrant {
        uint256 amount = launchFeesOwed;
        require(amount > 0, "PBTokenFactoryUSDC: no launch fees");
        launchFeesOwed = 0;
        _pushQuote(msg.sender, amount);
        emit LaunchFeesClaimed(msg.sender, amount);
    }

    /**
     * @notice Claim the trading fees accrued for one of your tokens
     *         (USDC; pull-based, as v1/v2).
     */
    function claimCreatorFees(address tokenAddress) external nonReentrant {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryUSDC: unknown token");
        require(msg.sender == info.creator, "PBTokenFactoryUSDC: not creator");
        uint256 amount = creatorFeesOwed[tokenAddress];
        require(amount > 0, "PBTokenFactoryUSDC: no fees to claim");
        creatorFeesOwed[tokenAddress] = 0;
        _pushQuote(msg.sender, amount);
        emit CreatorFeesClaimed(tokenAddress, msg.sender, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "PBTokenFactoryUSDC: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ─── Uniswap helpers (same math as v2) ──────────────────────────────────
    /// @dev sqrtPriceX96 for a fresh pool at the curve's exit ratio:
    ///      price = USDC-side amount / token-side amount (raw units),
    ///      expressed in token0/token1 orientation.
    ///
    ///      FORM CHANGED FROM PBTokenFactoryV2 — a real bug the USDC
    ///      variant exposed. The v2 form computed
    ///      isqrt(((a << 96) / b) << 96 + …): shifts never panic in
    ///      Solidity, so when a/b ≳ 2^64 the intermediate silently
    ///      WRAPS and the pool initializes at a garbage price (the real
    ///      position manager then reverts the mint: "Price slippage
    ///      check"). An 18-decimal token against a 6-decimal quote has
    ///      a/b ≈ 3e20 — always past the wrap point in the
    ///      token-is-token1 orientation. (At ETH scale both orientations
    ///      stay ≲ 2^37, which is why v2 never hit it; the hazard is
    ///      recorded in the phase-1 report for the v2 line as well.)
    ///      This form — isqrt((a << 128) / b) << 32 — keeps every
    ///      intermediate in range for any a < 2^128 (the token side is
    ///      bounded by the 1e27 raw supply) and loses < 2^-90 relative
    ///      precision, far below one pool tick.
    function _sqrtPriceX96(bool tokenIsToken0, uint256 seedQuote, uint256 tokenAmt)
        internal
        pure
        returns (uint160)
    {
        uint256 a = tokenIsToken0 ? seedQuote : tokenAmt;   // token1 amount
        uint256 b = tokenIsToken0 ? tokenAmt : seedQuote;   // token0 amount
        uint256 price = _integerSqrt((a << 128) / b) << 32;
        require(price > 0 && price <= type(uint160).max, "PBTokenFactoryUSDC: price range");
        return uint160(price);
    }

    function _integerSqrt(uint256 value) internal pure returns (uint256) {
        if (value < 2) return value;
        uint256 x = uint256(1) << ((_bitLength(value) + 1) / 2);
        uint256 y = (x + value / x) / 2;
        while (y < x) {
            x = y;
            y = (x + value / x) / 2;
        }
        return x;
    }

    function _bitLength(uint256 value) internal pure returns (uint256 length) {
        while (value > 0) {
            value >>= 1;
            length++;
        }
    }

    /// @dev The position manager safe-mints the LP NFT to this contract at
    ///      graduation; accept it (it is burned in the same transaction).
    function onERC721Received(
        address,
        address,
        uint256,
        bytes calldata
    ) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }
}
