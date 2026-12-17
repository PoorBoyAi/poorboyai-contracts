// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title MockPositionNFT
 * @notice TEST HELPER ONLY — not part of the LaunchPad. A minimal ERC-721
 *         stand-in for a Uniswap V3 / Slipstream position manager, just
 *         enough for PBLiquidityLocker tests: mint + safeTransferFrom with
 *         the real onERC721Received receiver check.
 */
contract MockPositionNFT {
    mapping(uint256 => address) public ownerOf;

    function mint(address to, uint256 tokenId) external {
        require(to != address(0), "MockPositionNFT: zero to");
        require(ownerOf[tokenId] == address(0), "MockPositionNFT: already minted");
        ownerOf[tokenId] = to;
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        _move(from, to, tokenId);
    }

    function safeTransferFrom(
        address from,
        address to,
        uint256 tokenId,
        bytes calldata
    ) external {
        _move(from, to, tokenId);
    }

    function _move(address from, address to, uint256 tokenId) internal {
        require(ownerOf[tokenId] == from, "MockPositionNFT: not owner");
        require(to != address(0), "MockPositionNFT: zero to");
        ownerOf[tokenId] = to;
        if (to.code.length > 0) {
            (bool ok, bytes memory ret) = to.call(
                abi.encodeWithSignature(
                    "onERC721Received(address,address,uint256,bytes)",
                    msg.sender,
                    from,
                    tokenId,
                    bytes("")
                )
            );
            require(
                ok && ret.length == 32 &&
                    abi.decode(ret, (bytes4)) == bytes4(0x150b7a02),
                "MockPositionNFT: receiver rejected"
            );
        }
    }
}
