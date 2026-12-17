// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title PBToken
 * @notice ERC-20 meme token deployed by PBTokenFactory.
 *         All supply is minted to the factory at creation and distributed
 *         via the bonding curve. Tokens are non-mintable after deployment.
 */
contract PBToken {
    // ─── ERC-20 State ───────────────────────────────────────────────────────
    string  public name;
    string  public symbol;
    string  public description;
    uint8   public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // ─── Metadata ───────────────────────────────────────────────────────────
    address public immutable factory;
    address public immutable creator;
    uint256 public immutable createdAt;
    string  public imageUrl;
    string  public websiteUrl;
    string  public twitterUrl;
    string  public telegramUrl;

    // ─── Events ─────────────────────────────────────────────────────────────
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ─── Constructor ────────────────────────────────────────────────────────
    constructor(
        string memory _name,
        string memory _symbol,
        string memory _description,
        address       _creator,
        string memory _imageUrl,
        string memory _websiteUrl,
        string memory _twitterUrl,
        string memory _telegramUrl
    ) {
        name        = _name;
        symbol      = _symbol;
        description = _description;
        creator     = _creator;
        imageUrl    = _imageUrl;
        websiteUrl  = _websiteUrl;
        twitterUrl  = _twitterUrl;
        telegramUrl = _telegramUrl;
        factory     = msg.sender;
        createdAt   = block.timestamp;

        // Mint entire supply to the factory — distributed via bonding curve only
        uint256 supply = 1_000_000_000 * 10 ** 18;
        totalSupply    = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    // ─── ERC-20 ─────────────────────────────────────────────────────────────
    function transfer(address to, uint256 amount) external returns (bool) {
        return _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "PBToken: insufficient allowance");
            allowance[from][msg.sender] = allowed - amount;
        }
        return _transfer(from, to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool) {
        require(to != address(0), "PBToken: transfer to zero address");
        require(balanceOf[from] >= amount, "PBToken: insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to]   += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    // ─── Factory-only ────────────────────────────────────────────────────────
    /// @dev Called by factory to transfer tokens to a buyer.
    function factoryTransfer(address to, uint256 amount) external {
        require(msg.sender == factory, "PBToken: caller is not factory");
        require(balanceOf[factory] >= amount, "PBToken: insufficient factory balance");
        balanceOf[factory] -= amount;
        balanceOf[to]      += amount;
        emit Transfer(factory, to, amount);
    }

    /// @dev Called by factory to reclaim tokens from a seller.
    function factoryBurn(address from, uint256 amount) external {
        require(msg.sender == factory, "PBToken: caller is not factory");
        require(balanceOf[from] >= amount, "PBToken: insufficient balance");
        balanceOf[from]    -= amount;
        balanceOf[factory] += amount;
        emit Transfer(from, factory, amount);
    }
}
