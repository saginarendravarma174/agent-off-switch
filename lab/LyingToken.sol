// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// A fake token a thief could deploy: it claims allowances the owner never gave and that never go away.
contract LyingToken {
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    function claim(address owner, uint160 count) external {
        for (uint160 i = 1; i <= count; i++) emit Approval(owner, address(i), type(uint256).max);
    }
    function allowance(address, address) external pure returns (uint256) { return type(uint256).max; }
    function approve(address, uint256) external pure returns (bool) { return true; }
    function balanceOf(address) external pure returns (uint256) { return type(uint256).max; }
}
