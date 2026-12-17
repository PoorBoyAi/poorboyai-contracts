// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title PBStakingReceipt
 * @notice stPBLP — the non-transferable receipt token for
 *         PBStakingVaultV2. It exists for exactly one reason: so a
 *         stake SHOWS in the staker's wallet (Coinbase Wallet,
 *         MetaMask, any ERC-20 wallet) as a token balance, the way
 *         staked positions show for the big staking products.
 *
 *         It is NOT a tradeable asset. transfer, transferFrom,
 *         approve, increaseAllowance and decreaseAllowance all
 *         revert: the receipt can never move wallet-to-wallet, can
 *         never be sold, and can never be approved away — so it can
 *         never reopen selling-while-staked. The only movements are
 *         mint (vault → staker, at stake time, 1:1 with the $PBLP
 *         actually credited) and burn (staker → void, at unstake
 *         time, exactly the unstaked amount), and only the vault
 *         itself can call them.
 *
 *         The token is deployed BY the vault inside the vault's
 *         constructor, so `vault` (msg.sender at construction) is the
 *         vault by construction — there is no separate deployment
 *         step and nothing to front-run or misconfigure.
 *
 *         Mint and burn emit the standard ERC-20 Transfer event so
 *         wallets and indexers track balances from logs. Decimals 18,
 *         matching the stake token.
 */
contract PBStakingReceipt {
    string public constant name = "Staked PoorBoyAI";
    string public constant symbol = "stPBLP";
    uint8 public constant decimals = 18;

    /// @notice The only address that can mint or burn: the
    ///         PBStakingVaultV2 that deployed this token.
    address public immutable vault;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    /// @notice Always zero — approvals revert, so no allowance can
    ///         ever exist. Present for ERC-20 read compatibility.
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    modifier onlyVault() {
        require(msg.sender == vault, "PBStakingReceipt: not vault");
        _;
    }

    constructor() {
        vault = msg.sender;
    }

    /// @notice Mint `amount` of receipt to `to`. Vault only (stake).
    function mint(address to, uint256 amount) external onlyVault {
        require(to != address(0), "PBStakingReceipt: mint to zero");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @notice Burn `amount` of receipt from `from`. Vault only
    ///         (unstake). The vault calls this only for the unstaking
    ///         user's own balance, for exactly the unstaked amount,
    ///         after its own locked-balance checks have passed.
    function burn(address from, uint256 amount) external onlyVault {
        require(balanceOf[from] >= amount, "PBStakingReceipt: burn exceeds balance");
        balanceOf[from] -= amount;
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }

    // ─── Non-transferable: every movement/approval path reverts ─────

    function transfer(address, uint256) external pure returns (bool) {
        revert("PBStakingReceipt: non-transferable");
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        revert("PBStakingReceipt: non-transferable");
    }

    function approve(address, uint256) external pure returns (bool) {
        revert("PBStakingReceipt: non-transferable");
    }

    function increaseAllowance(address, uint256) external pure returns (bool) {
        revert("PBStakingReceipt: non-transferable");
    }

    function decreaseAllowance(address, uint256) external pure returns (bool) {
        revert("PBStakingReceipt: non-transferable");
    }
}
