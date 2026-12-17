// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MockBatchToken
 * @notice TEST HELPER ONLY — not part of the LaunchPad. A mintable ERC-20
 *         whose transferFrom can be switched into misbehaving modes
 *         (return false / revert) to prove PBBatchSend's all-or-nothing
 *         handling of bad tokens.
 */
contract MockBatchToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // 0 = behave, 1 = transferFrom returns false (moves nothing),
    // 2 = transferFrom reverts
    uint8 public transferFromMode;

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

    function setTransferFromMode(uint8 mode) external {
        transferFromMode = mode;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "MockBatchToken: insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (transferFromMode == 1) return false;
        require(transferFromMode != 2, "MockBatchToken: forced revert");
        require(balanceOf[from] >= amount, "MockBatchToken: insufficient");
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "MockBatchToken: allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
