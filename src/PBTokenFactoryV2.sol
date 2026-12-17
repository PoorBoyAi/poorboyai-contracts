// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PBToken.sol";

interface IWETHMinimal {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface IERC20Minimal {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/**
 * @title INonfungiblePositionManagerMinimal
 * @notice The slice of Uniswap V3's NonfungiblePositionManager the factory
 *         uses at graduation: pool creation/initialization, position mint,
 *         and NFT transfer (for the permanent burn).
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
 * @title PBTokenFactoryV2
 * @notice PoorBoyAI LaunchPad factory, version 2. Same bonding curve and
 *         trading fees as v1; what changes is graduation and launch safety
 *         (Rowdy's decisions, 2026-11-16 — FACTORY-V2-PLAN-2026-11-16):
 *
 * GRADUATION SPLIT (printed in the launch terms, readable on-chain):
 *   A token graduates when its real ETH reserve reaches
 *   GRADUATION_THRESHOLD. At graduation, exactly POOL_SEED_ETH of the
 *   reserve seeds the token's Uniswap V3 pool (paired with ALL of the
 *   curve's remaining tokens) and the rest of the reserve is the
 *   creator's graduation payout. The payout is funded by the raised
 *   threshold, never by thinning the pool: the seed amount is fixed
 *   first, and the creator share is whatever remains after it.
 *
 * PERMANENT LP:
 *   The graduated pool's position NFT is burned in the graduation
 *   transaction itself (transferred to 0x000…dEaD). There is no locker,
 *   no unlock function, and no key — owner included — that can ever
 *   move it again. Every v2 coin's liquidity is locked for life.
 *
 * AUTOMATIC / PERMISSIONLESS SEEDING:
 *   Graduation needs no privileged key and no off-chain runner. Once a
 *   token is graduation-ready, ANYONE may call graduate(token); the
 *   split, the pool seeding, and the LP burn all happen inside that one
 *   transaction, in this contract.
 *
 * CREATOR PAYOUT IS PULL-BASED (fail-safe):
 *   The graduation payout accrues in creatorGraduationOwed and is
 *   claimed via claimGraduationPayout(). Graduation never pushes ETH
 *   to the creator, so a creator address that cannot receive ETH can
 *   never brick its own token's graduation; the amount simply stays
 *   claimable. (Trading creator fees keep v1's pull-based claim too.)
 *
 * ANTI-SWARM LAUNCH GUARDS (creator-set at creation):
 *   createTokenWithGuards lets a creator brake the launch window:
 *   a per-wallet cap on curve-bought tokens (maxWalletBps of supply)
 *   and/or a per-wallet buy cooldown, active only until the reserve
 *   reaches guardUntilReserve. Guards bind curve buys only — the snipe
 *   surface. They are not a holding cap (transfers in don't count) and
 *   they never block sells.
 *
 * BONDING CURVE (unchanged from v1): constant-product virtual AMM.
 *   effectiveEth = ethReserve + VIRTUAL_ETH; k = effectiveEth × tokenReserve.
 *   Fees: 1.00% platform + 0.50% creator on every trade, deducted before
 *   the curve math; creator trade fees accrue pull-based per token.
 *   Launch fee: createToken requires msg.value == launchFeeWei exactly
 *   (flat ≈$1 anti-junk charge, owner-kept current; 0 disables).
 */
contract PBTokenFactoryV2 {
    // ─── Constants ──────────────────────────────────────────────────────────
    uint256 public constant INITIAL_SUPPLY   = 1_000_000_000 * 10 ** 18; // 1B tokens
    uint256 public constant PLATFORM_FEE_BPS = 100;   // 1.00%
    uint256 public constant CREATOR_FEE_BPS  = 50;    // 0.50%
    uint256 public constant BPS_BASE         = 10_000;

    // Uniswap V3 pool fee tier for graduated pools (1.00%, as v1).
    uint24 public constant POOL_FEE_TIER = 10_000;
    // Full-range ticks for the 1% tier (tick spacing 200).
    int24 public constant TICK_LOWER = -887_200;
    int24 public constant TICK_UPPER = 887_200;
    // Graduation mints tolerate at most 1% placement slippage (v1 worker
    // discipline): a mint that cannot place ≥99% of the seed side reverts
    // the whole graduation instead of seeding a thinner pool.
    uint256 public constant MINT_SLIPPAGE_BPS = 100;
    // The burn address: LP position NFTs are transferred here at
    // graduation. Nothing can ever move them out again.
    address public constant LP_BURN_ADDRESS =
        0x000000000000000000000000000000000000dEaD;

    // ─── Graduation terms (constructor-set, immutable, on-chain readable) ──
    // Production values (derived 2026-11-16 from the live ETH price of
    // $1,829.71: $5,000 ≈ 2.732673483776117526 ETH of creator share over a
    // fixed 4.2 ETH pool seed): threshold 6.932673483776117526 ETH, seed
    // 4.2 ETH, virtual 1.073 ETH. A deployment passes its scale explicitly;
    // the Sepolia rehearsal ran the identical terms at 1:1000 scale.
    uint256 public immutable GRADUATION_THRESHOLD;
    uint256 public immutable POOL_SEED_ETH;
    uint256 public immutable VIRTUAL_ETH;
    address public immutable WETH;
    address public immutable POSITION_MANAGER;

    // ─── State ──────────────────────────────────────────────────────────────
    address public owner;
    uint256 public platformFeesAccrued;

    // Launch fee (as v1): exact ETH createToken requires; pull-based claim.
    uint256 public launchFeeWei;
    uint256 public launchFeesOwed;

    // Pull-based creator trading fees (as v1): token → ETH owed.
    mapping(address => uint256) public creatorFeesOwed;
    // Pull-based creator graduation payouts: token → ETH owed.
    mapping(address => uint256) public creatorGraduationOwed;

    // Anti-swarm guard accounting: token → buyer → tokens bought on the
    // curve while guards were active / last buy timestamp.
    mapping(address => mapping(address => uint256)) public guardBought;
    mapping(address => mapping(address => uint256)) public lastBuyAt;

    struct TokenInfo {
        address tokenAddress;
        address creator;
        uint256 ethReserve;        // real ETH in the curve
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

    // Reentrancy latch for the graduation sequence (external calls to the
    // position manager happen inside it).
    bool private _graduating;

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
        uint256 newPrice,
        uint256 timestamp
    );
    event GraduationReady(
        address indexed tokenAddress,
        uint256 ethReserve,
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
        uint256 ethReserve,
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
        require(msg.sender == owner, "PBTokenFactoryV2: not owner");
        _;
    }

    // ─── Constructor ────────────────────────────────────────────────────────
    /**
     * @param weth              WETH9 address on the deployment chain.
     * @param positionManager   Uniswap V3 NonfungiblePositionManager.
     * @param graduationThreshold Real-reserve ETH at which a token graduates.
     * @param poolSeedEth       Exact ETH that seeds the graduated pool.
     * @param virtualEth        Virtual ETH offset of the bonding curve.
     */
    constructor(
        address weth,
        address positionManager,
        uint256 graduationThreshold,
        uint256 poolSeedEth,
        uint256 virtualEth
    ) {
        require(weth != address(0), "PBTokenFactoryV2: zero WETH");
        require(positionManager != address(0), "PBTokenFactoryV2: zero manager");
        require(poolSeedEth > 0, "PBTokenFactoryV2: zero seed");
        require(
            graduationThreshold > poolSeedEth,
            "PBTokenFactoryV2: threshold must exceed seed"
        );
        require(virtualEth > 0, "PBTokenFactoryV2: zero virtual");
        owner = msg.sender;
        WETH = weth;
        POSITION_MANAGER = positionManager;
        GRADUATION_THRESHOLD = graduationThreshold;
        POOL_SEED_ETH = poolSeedEth;
        VIRTUAL_ETH = virtualEth;
    }

    // ─── Token Creation ─────────────────────────────────────────────────────
    /**
     * @notice Deploy a new coin on the bonding curve. Requires msg.value
     *         to equal launchFeeWei exactly (the flat ≈$1 launch fee;
     *         0 while disabled). The fee accrues pull-based.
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
            _name, _symbol, _description, _imageUrl, _websiteUrl,
            _twitterUrl, _telegramUrl, 0, 0, 0
        );
    }

    /**
     * @notice Deploy a new coin with creator-set anti-swarm launch guards.
     * @param maxWalletBps    Max share of the 1B supply (bps) one wallet
     *                        may accumulate via curve buys while guards
     *                        are active. 0 = no cap.
     * @param cooldownSeconds Min seconds between one wallet's buys while
     *                        guards are active. 0 = no cooldown.
     * @param guardUntilReserve Guards lapse once ethReserve reaches this
     *                        level (must be ≤ GRADUATION_THRESHOLD). 0 with
     *                        any guard on = lapse at half the threshold.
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
    ) external payable returns (address tokenAddress) {
        require(maxWalletBps <= BPS_BASE, "PBTokenFactoryV2: cap over 100%");
        require(
            guardUntilReserve <= GRADUATION_THRESHOLD,
            "PBTokenFactoryV2: guard window past threshold"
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
        require(msg.value == launchFeeWei, "PBTokenFactoryV2: launch fee");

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
            ethReserve   : 0,
            tokenReserve : INITIAL_SUPPLY,
            k            : VIRTUAL_ETH * INITIAL_SUPPLY,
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
        launchFeesOwed += msg.value;

        emit TokenCreated(tokenAddress, msg.sender, _name, _symbol, block.timestamp);
        emit LaunchFeePaid(msg.sender, tokenAddress, msg.value);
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
        require(msg.value > 0, "PBTokenFactoryV2: send ETH to buy");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryV2: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactoryV2: token graduating");

        // Guards are evaluated against the reserve level this buy starts
        // from: once the reserve has reached guardUntilReserve the launch
        // window is over and buys are unguarded.
        bool guardsActive =
            info.guardUntilReserve > 0 && info.ethReserve < info.guardUntilReserve;
        if (guardsActive && info.guardCooldownSeconds > 0) {
            require(
                block.timestamp >=
                    lastBuyAt[tokenAddress][msg.sender] + info.guardCooldownSeconds,
                "PBTokenFactoryV2: buy cooldown"
            );
        }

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

        require(tokensOut >= minTokensOut, "PBTokenFactoryV2: slippage exceeded");
        require(tokensOut > 0, "PBTokenFactoryV2: zero tokens out");

        if (guardsActive) {
            if (info.guardMaxWalletBps > 0) {
                uint256 cap = (INITIAL_SUPPLY * info.guardMaxWalletBps) / BPS_BASE;
                require(
                    guardBought[tokenAddress][msg.sender] + tokensOut <= cap,
                    "PBTokenFactoryV2: wallet cap"
                );
            }
            guardBought[tokenAddress][msg.sender] += tokensOut;
            lastBuyAt[tokenAddress][msg.sender] = block.timestamp;
        }

        // ── Update state ───────────────────────────────────────────────────
        info.ethReserve   += netEth;
        info.tokenReserve  = newTokenReserve;

        // ── Transfer tokens; accrue the creator fee (pull-based) ───────────
        PBToken(tokenAddress).factoryTransfer(msg.sender, tokensOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        uint256 newPrice = ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, true, msg.value, tokensOut, newPrice, block.timestamp);

        // ── Graduation check ───────────────────────────────────────────────
        if (!info.graduated && !info.graduationReady && info.ethReserve >= GRADUATION_THRESHOLD) {
            info.graduationReady = true;
            emit GraduationReady(tokenAddress, info.ethReserve, info.tokenReserve);
        }
    }

    /**
     * @notice Sell tokens for ETH. Guards never block sells.
     */
    function sell(address tokenAddress, uint256 tokenAmount, uint256 minEthOut)
        external
    {
        require(tokenAmount > 0, "PBTokenFactoryV2: zero token amount");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryV2: unknown token");
        require(!info.graduated && !info.graduationReady, "PBTokenFactoryV2: token graduating");

        PBToken(tokenAddress).factoryBurn(msg.sender, tokenAmount);

        uint256 effectiveEth    = info.ethReserve + VIRTUAL_ETH;
        uint256 newTokenReserve = info.tokenReserve + tokenAmount;
        uint256 newEffectiveEth = info.k / newTokenReserve;
        uint256 grossEthOut     = effectiveEth - newEffectiveEth;

        require(grossEthOut <= info.ethReserve, "PBTokenFactoryV2: insufficient reserve");

        uint256 platformFee = (grossEthOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossEthOut * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netEthOut   = grossEthOut - platformFee - creatorFee;

        require(netEthOut >= minEthOut, "PBTokenFactoryV2: slippage exceeded");

        platformFeesAccrued += platformFee;

        info.ethReserve   -= grossEthOut;
        info.tokenReserve  = newTokenReserve;

        payable(msg.sender).transfer(netEthOut);
        creatorFeesOwed[tokenAddress] += creatorFee;

        uint256 newPrice = ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;

        emit Trade(tokenAddress, msg.sender, false, netEthOut, tokenAmount, newPrice, block.timestamp);
    }

    // ─── Graduation (permissionless, self-contained) ────────────────────────
    /**
     * @notice Graduate a ready token: seed its Uniswap V3 pool with
     *         POOL_SEED_ETH + all remaining curve tokens, burn the LP
     *         position NFT forever, and accrue the rest of the reserve
     *         as the creator's pull-based graduation payout.
     * @dev    Callable by ANYONE once the token is graduation-ready — no
     *         role, no runner, no discretion: the split is fixed by the
     *         immutable terms above. State is finalized before any
     *         external call; a mint that cannot place ≥99% of the seed
     *         side reverts the whole graduation (retryable) rather than
     *         seeding a thinner pool.
     */
    function graduate(address tokenAddress) external {
        require(!_graduating, "PBTokenFactoryV2: graduation in progress");
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryV2: unknown token");
        require(info.graduationReady, "PBTokenFactoryV2: not ready");
        require(!info.graduated, "PBTokenFactoryV2: already graduated");

        uint256 reserve = info.ethReserve;
        uint256 tokenAmount = info.tokenReserve;
        uint256 seed = POOL_SEED_ETH;

        // ── Effects first ──────────────────────────────────────────────────
        info.ethReserve = 0;
        info.tokenReserve = 0;
        info.graduated = true;
        _graduating = true;

        // ── Seed the pool ──────────────────────────────────────────────────
        bool tokenIsToken0 = tokenAddress < WETH;
        address token0 = tokenIsToken0 ? tokenAddress : WETH;
        address token1 = tokenIsToken0 ? WETH : tokenAddress;
        uint256 amount0Desired = tokenIsToken0 ? tokenAmount : seed;
        uint256 amount1Desired = tokenIsToken0 ? seed : tokenAmount;
        uint160 sqrtPrice = _sqrtPriceX96(tokenIsToken0, seed, tokenAmount);

        IWETHMinimal(WETH).deposit{value: seed}();
        require(
            IERC20Minimal(WETH).approve(POSITION_MANAGER, seed),
            "PBTokenFactoryV2: WETH approve failed"
        );
        require(
            IERC20Minimal(tokenAddress).approve(POSITION_MANAGER, tokenAmount),
            "PBTokenFactoryV2: token approve failed"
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

        // Unwrap any seed the mint could not place (rounding dust) so the
        // creator payout below is payable in ETH to the last wei. The
        // latch guarantees this WETH balance is this graduation's alone.
        uint256 wethLeft = IERC20Minimal(WETH).balanceOf(address(this));
        if (wethLeft > 0) {
            IWETHMinimal(WETH).withdraw(wethLeft);
        }

        // ── Burn the LP forever ────────────────────────────────────────────
        pm.transferFrom(address(this), LP_BURN_ADDRESS, positionId);

        // ── Creator payout: the remainder of the reserve, pull-based ──────
        // Every reserve wei is now either in the pool (seedUsed) or owed
        // to the creator — the seed allocation was fixed first and the
        // creator is never paid out of it.
        uint256 creatorShare = reserve - seedUsed;
        creatorGraduationOwed[tokenAddress] += creatorShare;

        info.graduatedPool = pool;
        info.graduatedPositionId = positionId;
        _graduating = false;

        emit Graduated(
            tokenAddress, pool, positionId, reserve, seed, seedUsed,
            tokenAmount, creatorShare
        );
    }

    /**
     * @notice Claim the graduation payout for one of your tokens.
     * @dev    Pull-based: the balance is zeroed before the send; if the
     *         send fails the claim reverts and the payout stays claimable.
     *         Pays only the token's recorded creator.
     */
    function claimGraduationPayout(address tokenAddress) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryV2: unknown token");
        require(msg.sender == info.creator, "PBTokenFactoryV2: not creator");
        uint256 amount = creatorGraduationOwed[tokenAddress];
        require(amount > 0, "PBTokenFactoryV2: no payout to claim");
        creatorGraduationOwed[tokenAddress] = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactoryV2: payout claim failed");
        emit GraduationPayoutClaimed(tokenAddress, msg.sender, amount);
    }

    // ─── Views ──────────────────────────────────────────────────────────────
    function tokenCreator(address tokenAddress) external view returns (address) {
        return tokens[tokenAddress].creator;
    }

    function isGraduated(address tokenAddress) external view returns (bool) {
        return tokens[tokenAddress].graduated;
    }

    function getBuyQuote(address tokenAddress, uint256 ethIn)
        external view returns (uint256 tokensOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated) {
            return (0, 0);
        }
        uint256 platformFee = (ethIn * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (ethIn * CREATOR_FEE_BPS)  / BPS_BASE;
        uint256 netEth      = ethIn - platformFee - creatorFee;

        uint256 effectiveEth    = info.ethReserve + VIRTUAL_ETH;
        uint256 newEffectiveEth = effectiveEth + netEth;
        uint256 newTokenReserve = info.k / newEffectiveEth;
        tokensOut               = info.tokenReserve - newTokenReserve;
        pricePerToken = (newEffectiveEth * 1e18) / newTokenReserve;
    }

    function getSellQuote(address tokenAddress, uint256 tokenAmount)
        external view returns (uint256 ethOut, uint256 pricePerToken)
    {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0) || info.graduationReady || info.graduated) {
            return (0, 0);
        }
        uint256 effectiveEth    = info.ethReserve + VIRTUAL_ETH;
        uint256 newTokenReserve = info.tokenReserve + tokenAmount;
        uint256 newEffectiveEth = info.k / newTokenReserve;
        uint256 grossEthOut     = effectiveEth - newEffectiveEth;

        uint256 platformFee = (grossEthOut * PLATFORM_FEE_BPS) / BPS_BASE;
        uint256 creatorFee  = (grossEthOut * CREATOR_FEE_BPS)  / BPS_BASE;
        ethOut              = grossEthOut - platformFee - creatorFee;
        pricePerToken = (newEffectiveEth * 1e18) / newTokenReserve;
    }

    function getSpotPrice(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.tokenAddress == address(0)) return 0;
        return ((info.ethReserve + VIRTUAL_ETH) * 1e18) / info.tokenReserve;
    }

    function getGraduationProgress(address tokenAddress) external view returns (uint256) {
        TokenInfo storage info = tokens[tokenAddress];
        if (info.graduated || info.graduationReady) return 100;
        if (info.ethReserve == 0) return 0;
        uint256 progress = (info.ethReserve * 100) / GRADUATION_THRESHOLD;
        return progress > 100 ? 100 : progress;
    }

    function totalTokens() external view returns (uint256) {
        return allTokens.length;
    }

    // ─── Admin (as v1; no graduation powers exist to hold) ──────────────────
    function withdrawPlatformFees() external onlyOwner {
        uint256 amount = platformFeesAccrued;
        platformFeesAccrued = 0;
        payable(owner).transfer(amount);
    }

    function setLaunchFeeWei(uint256 newLaunchFeeWei) external onlyOwner {
        emit LaunchFeeUpdated(launchFeeWei, newLaunchFeeWei);
        launchFeeWei = newLaunchFeeWei;
    }

    function claimLaunchFees() external onlyOwner {
        uint256 amount = launchFeesOwed;
        require(amount > 0, "PBTokenFactoryV2: no launch fees");
        launchFeesOwed = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactoryV2: launch fee claim failed");
        emit LaunchFeesClaimed(msg.sender, amount);
    }

    /**
     * @notice Claim the trading fees accrued for one of your tokens
     *         (v1 pull-based path, unchanged).
     */
    function claimCreatorFees(address tokenAddress) external {
        TokenInfo storage info = tokens[tokenAddress];
        require(info.tokenAddress != address(0), "PBTokenFactoryV2: unknown token");
        require(msg.sender == info.creator, "PBTokenFactoryV2: not creator");
        uint256 amount = creatorFeesOwed[tokenAddress];
        require(amount > 0, "PBTokenFactoryV2: no fees to claim");
        creatorFeesOwed[tokenAddress] = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBTokenFactoryV2: fee claim failed");
        emit CreatorFeesClaimed(tokenAddress, msg.sender, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "PBTokenFactoryV2: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ─── Uniswap helpers ────────────────────────────────────────────────────
    /// @dev sqrtPriceX96 for a fresh pool at the curve's exit ratio:
    ///      price = WETH-side amount / token-side amount (raw units),
    ///      expressed in token0/token1 orientation. Computes
    ///      sqrt((a << 192) / b) in two 96-bit steps so the intermediate
    ///      never overflows: amounts here are bounded by INITIAL_SUPPLY
    ///      and the reserve, far inside the headroom this leaves.
    function _sqrtPriceX96(bool tokenIsToken0, uint256 seedEth, uint256 tokenAmt)
        internal
        pure
        returns (uint160)
    {
        uint256 a = tokenIsToken0 ? seedEth : tokenAmt;   // token1 amount
        uint256 b = tokenIsToken0 ? tokenAmt : seedEth;   // token0 amount
        uint256 aShift = a << 96;
        uint256 q = ((aShift / b) << 96) + (((aShift % b) << 96) / b);
        uint256 price = _integerSqrt(q);
        require(price > 0 && price <= type(uint160).max, "PBTokenFactoryV2: price range");
        return uint160(price);
    }

    function _integerSqrt(uint256 value) internal pure returns (uint256) {
        if (value < 2) return value;
        uint256 x = uint256(1) << (( _bitLength(value) + 1) / 2);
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

    receive() external payable {}
}
