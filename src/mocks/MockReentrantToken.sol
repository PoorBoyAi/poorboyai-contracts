// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IBatchSend {
    struct Leg {
        address token;
        address to;
        uint256 amount;
    }

    function batchSend(Leg[] calldata legs) external payable;
}

/**
 * @title MockReentrantToken
 * @notice TEST HELPER ONLY — not part of the LaunchPad. An ERC-20 whose
 *         transferFrom tries to reenter PBBatchSend.batchSend mid-batch.
 *         Used to prove the reentrancy guard makes the whole batch
 *         revert and no funds move.
 */
contract MockReentrantToken {
    string public constant name = "Reentrant Token";
    string public constant symbol = "RENT";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public target; // the PBBatchSend under attack
    address public accomplice; // a well-behaved token the inner batch would move

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function setTarget(address target_) external {
        target = target_;
    }

    function setAccomplice(address accomplice_) external {
        accomplice = accomplice_;
    }

    /// @dev Lets this contract approve the batch sender to spend its
    ///      accomplice tokens, funding the inner (reentrant) batch.
    function approveAccomplice(address spender, uint256 amount) external {
        (bool ok, ) = accomplice.call(
            abi.encodeWithSignature("approve(address,uint256)", spender, amount)
        );
        require(ok, "MockReentrantToken: accomplice approve failed");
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

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "MockReentrantToken: insufficient");
        require(allowance[from][msg.sender] >= amount, "MockReentrantToken: allowance");

        // The attack: reenter the batch sender while it is mid-batch
        // with an otherwise VALID inner batch (funded by this contract's
        // own accomplice-token balance + allowance). Only the guard can
        // stop it. Propagate the refusal so the outer batch fails too.
        IBatchSend.Leg[] memory legs = new IBatchSend.Leg[](1);
        legs[0] = IBatchSend.Leg({ token: accomplice, to: from, amount: 1 });
        (bool ok, ) = target.call(
            abi.encodeWithSelector(IBatchSend.batchSend.selector, legs)
        );
        require(ok, "MockReentrantToken: reentry outcome");

        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
