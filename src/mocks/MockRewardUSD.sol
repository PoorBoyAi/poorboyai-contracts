// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MockRewardUSD
 * @notice TEST HELPER ONLY — not part of the LaunchPad. A mintable
 *         6-decimal ERC-20 standing in for USDC in PBStakingVault tests
 *         and the Sepolia proof. transfer/transferFrom can be switched
 *         into misbehaving modes (return false / revert) to prove the
 *         vault's checked-transfer handling.
 */
contract MockRewardUSD {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // 0 = behave, 1 = transfers return false (move nothing),
    // 2 = transfers revert
    uint8 public transferMode;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function setTransferMode(uint8 mode) external {
        transferMode = mode;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (transferMode == 1) return false;
        require(transferMode != 2, "MockRewardUSD: forced revert");
        require(balanceOf[msg.sender] >= amount, "MockRewardUSD: insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (transferMode == 1) return false;
        require(transferMode != 2, "MockRewardUSD: forced revert");
        require(balanceOf[from] >= amount, "MockRewardUSD: insufficient");
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "MockRewardUSD: allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
