// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title PBStakingVault
 * @notice PoorBoyAI's own staking vault (design: STAKING-DESIGN-2026-12-06.md).
 *         Holders stake the stake token; each stake is locked for
 *         `lockDuration`. The house deposits reward token as revenue, and
 *         the vault streams it to stakers pro-rata by share of the pool
 *         over time (reward-per-token accumulator).
 *
 *         The contract distributes ONLY what has actually been deposited:
 *         it cannot mint rewards, cannot promise an APY, and with zero
 *         deposits the rewards are exactly zero, by construction.
 *
 *         Owner powers are deliberately narrow (see the design doc §5):
 *         deposit rewards, pause NEW stakes, set caps within hard-coded
 *         ceilings, recover unrelated tokens, two-step ownership transfer.
 *         There is NO path — for anyone, including the owner — that moves
 *         stake principal or reward funds out of the vault except
 *         unstake()/claim() paying the staking user themselves. Claims
 *         and unstakes can never be paused. No proxy, no upgrade, no ETH
 *         path.
 *
 *         Token addresses are constructor parameters: the identical
 *         bytecode runs on Sepolia with stand-ins (W0P + a mock USDC)
 *         and on mainnet with $PBLP + USDC. The stake token is assumed
 *         18 decimals (true for both); caps are raw units.
 */
contract PBStakingVault {
    // ─── Tokens & lock (immutable) ──────────────────────────────────────
    address public immutable stakeToken;
    address public immutable rewardToken;
    uint256 public immutable lockDuration;

    // ─── Caps ───────────────────────────────────────────────────────────
    /// @notice Hard ceilings for the owner-adjustable caps (raw units,
    ///         18-decimal stake token assumed). The owner can lower caps
    ///         freely and raise them only up to these ceilings.
    uint256 public constant PER_WALLET_HARD_MAX = 10_000_000 ether;
    uint256 public constant TOTAL_POOL_HARD_MAX = 100_000_000 ether;
    uint256 public immutable initialPerWalletCap;
    uint256 public immutable initialTotalCap;
    uint256 public perWalletCap;
    uint256 public totalCap;

    // ─── Ownership (two-step transfer) ──────────────────────────────────
    address public owner;
    address public pendingOwner;

    // ─── Pause (new stakes only — exits are never pausable) ─────────────
    bool public stakesPaused;

    // ─── Reward accumulator (design doc §2) ─────────────────────────────
    uint256 private constant SCALE = 1e18;
    uint256 public rewardPerTokenStored;
    /// @notice Undistributed accumulator numerator carried across settles
    ///         (audit PB-REV-2026-002 M-01 fix): the division remainder of
    ///         each settle is added into the next settle's numerator
    ///         instead of being destroyed, so streamed rewards are
    ///         conserved exactly over the stream's life.
    uint256 public accrualCarry;
    uint256 public rewardRate; // reward-token raw units per second
    uint256 public periodFinish;
    uint256 public lastUpdateTime;
    /// @notice Division remainder carried into the next deposit so no
    ///         deposited unit is ever lost to rounding.
    uint256 public undistributed;
    uint256 public totalStaked;
    /// @notice Sum of settled-but-unclaimed rewards across all users.
    uint256 public totalUnclaimed;

    struct Lot {
        uint256 amount;
        uint256 unlockTime;
    }

    mapping(address => Lot[]) public lots;
    /// @notice Index of the user's first not-fully-consumed lot. Lots
    ///         before the head are all fully consumed (consumption is
    ///         strictly FIFO), so scans start here instead of at 0 —
    ///         unstake gas stays bounded by live lots, not lifetime lots
    ///         (audit PB-REV-2026-002 L-01 fix).
    mapping(address => uint256) public lotHead;
    mapping(address => uint256) public stakedBalance;
    /// @notice Settled, claimable rewards per user.
    mapping(address => uint256) public rewards;
    mapping(address => uint256) public userRewardPerTokenPaid;

    // ─── Events ─────────────────────────────────────────────────────────
    event Staked(address indexed user, uint256 amount, uint256 unlockTime);
    event Unstaked(address indexed user, uint256 amount);
    event RewardsClaimed(address indexed user, uint256 amount);
    event RewardsDeposited(address indexed from, uint256 amount, uint256 duration, uint256 rewardRate);
    event CapsUpdated(uint256 perWalletCap, uint256 totalCap);
    event StakesPaused();
    event StakesUnpaused();
    event Recovered(address indexed token, uint256 amount);
    event OwnershipNominated(address indexed currentOwner, address indexed nominee);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ─── Reentrancy guard (hand-rolled, tree style) ─────────────────────
    uint256 private _status = 1;

    modifier nonReentrant() {
        require(_status == 1, "PBStakingVault: reentrant call");
        _status = 2;
        _;
        _status = 1;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "PBStakingVault: not owner");
        _;
    }

    constructor(
        address stakeToken_,
        address rewardToken_,
        uint256 lockDuration_,
        uint256 perWalletCap_,
        uint256 totalCap_
    ) {
        require(stakeToken_ != address(0), "PBStakingVault: zero stake token");
        require(rewardToken_ != address(0), "PBStakingVault: zero reward token");
        require(stakeToken_ != rewardToken_, "PBStakingVault: tokens identical");
        require(lockDuration_ > 0, "PBStakingVault: zero lock duration");
        require(perWalletCap_ > 0, "PBStakingVault: zero per-wallet cap");
        require(perWalletCap_ <= PER_WALLET_HARD_MAX, "PBStakingVault: per-wallet cap above hard max");
        require(totalCap_ >= perWalletCap_, "PBStakingVault: total cap below per-wallet cap");
        require(totalCap_ <= TOTAL_POOL_HARD_MAX, "PBStakingVault: total cap above hard max");

        stakeToken = stakeToken_;
        rewardToken = rewardToken_;
        lockDuration = lockDuration_;
        perWalletCap = perWalletCap_;
        totalCap = totalCap_;
        initialPerWalletCap = perWalletCap_;
        initialTotalCap = totalCap_;
        owner = msg.sender;
        lastUpdateTime = block.timestamp;
    }

    // ─── Core: stake / unstake / claim ──────────────────────────────────

    /**
     * @notice Stake `amount` of the stake token. Credited amount is what
     *         actually arrives (balance delta), so a fee-on-transfer
     *         token can never create unbacked stake. The stake is locked
     *         until now + lockDuration.
     */
    function stake(uint256 amount) external nonReentrant {
        require(!stakesPaused, "PBStakingVault: stakes paused");
        require(amount > 0, "PBStakingVault: zero stake");
        require(
            stakedBalance[msg.sender] + amount <= perWalletCap,
            "PBStakingVault: per-wallet cap exceeded"
        );
        require(totalStaked + amount <= totalCap, "PBStakingVault: total cap exceeded");

        _settle(msg.sender);

        uint256 received = _pullTokens(stakeToken, msg.sender, amount);
        require(received > 0, "PBStakingVault: nothing received");

        uint256 unlockTime = block.timestamp + lockDuration;
        lots[msg.sender].push(Lot({ amount: received, unlockTime: unlockTime }));
        stakedBalance[msg.sender] += received;
        totalStaked += received;

        emit Staked(msg.sender, received, unlockTime);
    }

    /**
     * @notice Withdraw `amount` of principal. Only lots whose lock has
     *         expired count; they are consumed oldest-first. Reverts if
     *         the unlocked total is below `amount`.
     */
    function unstake(uint256 amount) external nonReentrant {
        require(amount > 0, "PBStakingVault: zero unstake");
        require(amount <= stakedBalance[msg.sender], "PBStakingVault: exceeds stake");

        _settle(msg.sender);

        uint256 remaining = amount;
        Lot[] storage userLots = lots[msg.sender];
        for (uint256 i = lotHead[msg.sender]; i < userLots.length && remaining > 0; i++) {
            Lot storage lot = userLots[i];
            if (lot.amount == 0 || lot.unlockTime > block.timestamp) continue;
            uint256 take = lot.amount < remaining ? lot.amount : remaining;
            lot.amount -= take;
            remaining -= take;
        }
        require(remaining == 0, "PBStakingVault: stake still locked");

        // Advance the head past every fully consumed lot (a prefix —
        // consumption is strictly FIFO, and stakes always credit > 0,
        // so a zero-amount lot is always a consumed one).
        uint256 head = lotHead[msg.sender];
        while (head < userLots.length && userLots[head].amount == 0) {
            head++;
        }
        lotHead[msg.sender] = head;

        stakedBalance[msg.sender] -= amount;
        totalStaked -= amount;

        _transferTokens(stakeToken, msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    /// @notice Claim all settled rewards. Reverts if nothing has accrued.
    function claim() external nonReentrant {
        _settle(msg.sender);

        uint256 amount = rewards[msg.sender];
        require(amount > 0, "PBStakingVault: nothing to claim");
        rewards[msg.sender] = 0;
        totalUnclaimed -= amount;

        _transferTokens(rewardToken, msg.sender, amount);
        emit RewardsClaimed(msg.sender, amount);
    }

    // ─── Owner: reward deposits ─────────────────────────────────────────

    /**
     * @notice Deposit `amount` of reward token to be streamed to stakers
     *         over `duration` seconds. Any still-streaming remainder of
     *         the previous deposit and the rounding carry-over roll into
     *         the new stream. Fails loud when nobody is staking — revenue
     *         is never burned into an empty pool.
     */
    function depositRewards(uint256 amount, uint256 duration) external onlyOwner nonReentrant {
        require(amount > 0, "PBStakingVault: zero deposit");
        require(duration > 0, "PBStakingVault: zero duration");
        require(totalStaked > 0, "PBStakingVault: no stakers");

        _settle(address(0));

        uint256 leftover = 0;
        if (block.timestamp < periodFinish) {
            leftover = rewardRate * (periodFinish - block.timestamp);
        }

        uint256 received = _pullTokens(rewardToken, msg.sender, amount);
        require(received > 0, "PBStakingVault: nothing received");

        uint256 total = received + leftover + undistributed;
        uint256 newRate = total / duration;
        require(newRate > 0, "PBStakingVault: deposit too small for duration");
        rewardRate = newRate;
        undistributed = total - newRate * duration;
        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + duration;

        emit RewardsDeposited(msg.sender, received, duration, newRate);
    }

    // ─── Owner: caps, pause, recovery, ownership ────────────────────────

    function setCaps(uint256 newPerWalletCap, uint256 newTotalCap) external onlyOwner {
        require(newPerWalletCap > 0, "PBStakingVault: zero per-wallet cap");
        require(newPerWalletCap <= PER_WALLET_HARD_MAX, "PBStakingVault: per-wallet cap above hard max");
        require(newTotalCap >= newPerWalletCap, "PBStakingVault: total cap below per-wallet cap");
        require(newTotalCap <= TOTAL_POOL_HARD_MAX, "PBStakingVault: total cap above hard max");
        perWalletCap = newPerWalletCap;
        totalCap = newTotalCap;
        emit CapsUpdated(newPerWalletCap, newTotalCap);
    }

    function pauseStakes() external onlyOwner {
        require(!stakesPaused, "PBStakingVault: already paused");
        stakesPaused = true;
        emit StakesPaused();
    }

    function unpauseStakes() external onlyOwner {
        require(stakesPaused, "PBStakingVault: not paused");
        stakesPaused = false;
        emit StakesUnpaused();
    }

    /**
     * @notice Recover tokens sent to the vault by mistake. The stake
     *         token and the reward token are protected: they can never
     *         leave through this path (or any owner path).
     */
    function recoverERC20(address token, uint256 amount) external onlyOwner nonReentrant {
        require(token != address(0), "PBStakingVault: zero token");
        require(token != stakeToken, "PBStakingVault: stake token protected");
        require(token != rewardToken, "PBStakingVault: reward token protected");
        require(amount > 0, "PBStakingVault: zero amount");
        _transferTokens(token, msg.sender, amount);
        emit Recovered(token, amount);
    }

    function nominateOwner(address nominee) external onlyOwner {
        require(nominee != address(0), "PBStakingVault: zero nominee");
        require(nominee != owner, "PBStakingVault: already owner");
        pendingOwner = nominee;
        emit OwnershipNominated(owner, nominee);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "PBStakingVault: not nominee");
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, msg.sender);
    }

    // ─── Views ──────────────────────────────────────────────────────────

    /// @notice Rewards `user` could claim right now (settled + unsettled).
    function earned(address user) public view returns (uint256) {
        uint256 rpt = _rewardPerTokenAt(block.timestamp);
        uint256 accrued = (stakedBalance[user] * (rpt - userRewardPerTokenPaid[user])) / SCALE;
        return rewards[user] + accrued;
    }

    /// @notice Principal `user` could withdraw right now (locks expired).
    function unlockedBalance(address user) public view returns (uint256) {
        uint256 total = 0;
        Lot[] storage userLots = lots[user];
        for (uint256 i = lotHead[user]; i < userLots.length; i++) {
            if (userLots[i].unlockTime <= block.timestamp) total += userLots[i].amount;
        }
        return total;
    }

    function lotCount(address user) external view returns (uint256) {
        return lots[user].length;
    }

    // ─── Accumulator internals ──────────────────────────────────────────

    /// @dev The accumulator value as of `ts`, applying the empty-pool
    ///      rule: stream time is consumed only while the pool is non-empty.
    ///      The pending numerator includes `accrualCarry`, so this view
    ///      agrees exactly with what a settle at `ts` would store.
    function _rewardPerTokenAt(uint256 ts) internal view returns (uint256) {
        if (totalStaked == 0 || periodFinish <= lastUpdateTime) return rewardPerTokenStored;
        uint256 applicable = ts < periodFinish ? ts : periodFinish;
        if (applicable <= lastUpdateTime) return rewardPerTokenStored;
        uint256 numerator = accrualCarry + (applicable - lastUpdateTime) * rewardRate * SCALE;
        return rewardPerTokenStored + numerator / totalStaked;
    }

    /// @dev Advance the global accumulator to now, then settle `user`'s
    ///      unsettled accrual into their claimable balance (user == 0
    ///      settles globally only). The empty-pool branch shifts the
    ///      stream window forward so no stream time burns while empty;
    ///      exact because every balance change settles first, so the
    ///      pool was empty for the whole interval since lastUpdateTime.
    function _settle(address user) internal {
        uint256 nowTs = block.timestamp;
        if (periodFinish > lastUpdateTime) {
            if (totalStaked > 0) {
                uint256 applicable = nowTs < periodFinish ? nowTs : periodFinish;
                if (applicable > lastUpdateTime) {
                    // Carry the division remainder into accrualCarry
                    // instead of destroying it (M-01 fix): value is
                    // conserved exactly across settles, whatever the
                    // pool size when each settle happens.
                    uint256 numerator = accrualCarry +
                        (applicable - lastUpdateTime) * rewardRate * SCALE;
                    uint256 increment = numerator / totalStaked;
                    accrualCarry = numerator - increment * totalStaked;
                    rewardPerTokenStored += increment;
                    lastUpdateTime = applicable;
                }
            } else {
                uint256 remainingStream = periodFinish - lastUpdateTime;
                periodFinish = nowTs + remainingStream;
                lastUpdateTime = nowTs;
            }
        }
        if (user != address(0)) {
            uint256 accrued = (stakedBalance[user] *
                (rewardPerTokenStored - userRewardPerTokenPaid[user])) / SCALE;
            if (accrued > 0) {
                rewards[user] += accrued;
                totalUnclaimed += accrued;
            }
            userRewardPerTokenPaid[user] = rewardPerTokenStored;
        }
    }

    // ─── Token movement (checked, tree style) ───────────────────────────

    /// @dev Pull `amount` of `token` from `from`; returns what actually
    ///      arrived (balance delta), so fee-on-transfer tokens can
    ///      never create unbacked balances.
    function _pullTokens(address token, address from, uint256 amount) internal returns (uint256) {
        uint256 before = _balanceOf(token, address(this));
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, address(this), amount)
        );
        require(
            ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool)))),
            "PBStakingVault: transferFrom failed"
        );
        return _balanceOf(token, address(this)) - before;
    }

    function _transferTokens(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(
            abi.encodeWithSignature("transfer(address,uint256)", to, amount)
        );
        require(
            ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool)))),
            "PBStakingVault: transfer failed"
        );
    }

    function _balanceOf(address token, address account) internal view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(
            abi.encodeWithSignature("balanceOf(address)", account)
        );
        require(ok && ret.length == 32, "PBStakingVault: balanceOf failed");
        return abi.decode(ret, (uint256));
    }
}
