// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IStakingVault {
    function stake(uint256 amount) external;
    function unstake(uint256 amount) external;
    function claim() external;
}

/**
 * @title MockReentrantStaker
 * @notice TEST HELPER ONLY — not part of the LaunchPad. An ERC-20 whose
 *         transfer (the vault paying out a claim/unstake) tries to
 *         reenter the vault mid-payout. Used to prove the vault's
 *         reentrancy guard makes the payout fail and no funds move twice.
 */
contract MockReentrantStaker {
    string public constant name = "Reentrant Stake Token";
    string public constant symbol = "RSTK";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public target; // the PBStakingVault under attack
    uint8 public attackMode; // 0 = off, 1 = reenter stake, 2 = reenter claim, 3 = reenter unstake

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function setTarget(address target_) external {
        target = target_;
    }

    function setAttackMode(uint8 mode) external {
        attackMode = mode;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "MockReentrantStaker: insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);

        // The attack fires when the VAULT pays out (vault is msg.sender
        // on its own transfer call): reenter while the vault is mid-call.
        // Propagate the refusal so the outer payout fails too.
        if (attackMode != 0 && msg.sender == target) {
            bool ok;
            if (attackMode == 1) {
                (ok, ) = target.call(abi.encodeWithSelector(IStakingVault.stake.selector, 1));
            } else if (attackMode == 2) {
                (ok, ) = target.call(abi.encodeWithSelector(IStakingVault.claim.selector));
            } else {
                (ok, ) = target.call(abi.encodeWithSelector(IStakingVault.unstake.selector, 1));
            }
            require(ok, "MockReentrantStaker: reentry outcome");
        }
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "MockReentrantStaker: insufficient");
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "MockReentrantStaker: allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
