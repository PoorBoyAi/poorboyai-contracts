// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC721Receiver {
    function onERC721Received(
        address operator,
        address from,
        uint256 tokenId,
        bytes calldata data
    ) external returns (bytes4);
}

/**
 * @title PBFoundingHolder
 * @notice Soulbound ERC-721 badge for the $PBLP Founding Holder cohort —
 *         the launch-day loyalty snapshot (2026-11-15, 298 wallets).
 *
 * SOULBOUND, BY CONSTRUCTION (not by policy)
 * ──────────────────────────────────────────
 *   Every transfer and approval entry point reverts unconditionally —
 *   transferFrom, both safeTransferFrom forms, approve, and
 *   setApprovalForAll. There is no operator path, no owner override,
 *   and no unlock switch. The only state-changing surface is the
 *   owner's mint; a badge can be created exactly once, for exactly
 *   the wallet that earned it, and it can never move. There is no
 *   burn: a permanent record was the point of the badge.
 *
 * MINTING
 * ──────
 *   Owner-only (the deployer — on mainnet, the cold LaunchPad key).
 *   Token ids are 1-based and sequential; id N belongs to the Nth
 *   wallet of the snapshot list, forever. mint() mints one;
 *   mintBatch() mints the next slice of the list in one transaction
 *   so the full cohort lands in a handful of resumable batches.
 *   Minting stops permanently at the supply cap fixed at deploy.
 *
 * METADATA
 * ────────
 *   tokenURI(id) = baseURI + id + ".json", baseURI fixed at deploy.
 *   Per-number JSONs (name, image, attributes) are generated from the
 *   same snapshot order, so id N's metadata is wallet N's badge.
 *
 * DELIBERATE ABSENCES
 * ───────────────────
 *   No payments, no claims, no royalties, no pause, no setters of
 *   any kind after the constructor. Nothing to drain, nothing to
 *   reprice, nothing to seize.
 */
contract PBFoundingHolder {
    // ─── Constants ──────────────────────────────────────────────────────
    uint256 public constant MAX_SUPPLY_CEILING = 50_000;

    // ─── Immutable parameters (constructor) ─────────────────────────────
    address public immutable owner;
    string  public name;
    string  public symbol;
    string  public baseURI;
    uint256 public supplyCap;

    // ─── Live state ─────────────────────────────────────────────────────
    uint256 public totalMinted;

    mapping(uint256 => address) private _owners;
    mapping(address => uint256) private _balances;

    // ─── Events ─────────────────────────────────────────────────────────
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId);
    event ApprovalForAll(address indexed owner, address indexed operator, bool approved);
    event Mint(address indexed to, uint256 indexed tokenId);

    modifier onlyOwner() {
        require(msg.sender == owner, "PBFoundingHolder: not owner");
        _;
    }

    constructor(
        string memory name_,
        string memory symbol_,
        string memory baseURI_,
        uint256 supplyCap_
    ) {
        require(bytes(name_).length > 0, "PBFoundingHolder: empty name");
        require(bytes(baseURI_).length > 0, "PBFoundingHolder: empty baseURI");
        require(
            supplyCap_ >= 1 && supplyCap_ <= MAX_SUPPLY_CEILING,
            "PBFoundingHolder: bad supply cap"
        );
        owner     = msg.sender;
        name      = name_;
        symbol    = symbol_;
        baseURI   = baseURI_;
        supplyCap = supplyCap_;
    }

    // ─── Minting (owner only) ───────────────────────────────────────────
    /// @notice Mint the next numbered badge to `to`.
    function mint(address to) external onlyOwner {
        _mintOne(to);
    }

    /// @notice Mint the next badges to a slice of the snapshot list, in
    ///         order. Resumable: the next id is always totalMinted + 1,
    ///         so a re-run continues exactly where the last batch ended.
    function mintBatch(address[] calldata tos) external onlyOwner {
        require(tos.length > 0, "PBFoundingHolder: empty batch");
        for (uint256 i = 0; i < tos.length; i++) {
            _mintOne(tos[i]);
        }
    }

    function _mintOne(address to) internal {
        require(to != address(0), "PBFoundingHolder: zero recipient");
        require(totalMinted < supplyCap, "PBFoundingHolder: sold out");
        uint256 tokenId = totalMinted + 1; // ids are 1-based, sequential
        totalMinted = tokenId;
        _owners[tokenId] = to;
        _balances[to] += 1;
        emit Transfer(address(0), to, tokenId);
        emit Mint(to, tokenId);
        _checkReceiver(to, tokenId);
    }

    function _checkReceiver(address to, uint256 tokenId) internal {
        if (to.code.length > 0) {
            try IERC721Receiver(to).onERC721Received(msg.sender, address(0), tokenId, "")
                returns (bytes4 retval)
            {
                require(
                    retval == IERC721Receiver.onERC721Received.selector,
                    "PBFoundingHolder: receiver rejected"
                );
            } catch {
                revert("PBFoundingHolder: receiver rejected");
            }
        }
    }

    // ─── Soulbound: every transfer / approval path reverts ─────────────
    function transferFrom(address, address, uint256) external pure {
        revert("PBFoundingHolder: soulbound");
    }

    function safeTransferFrom(address, address, uint256) external pure {
        revert("PBFoundingHolder: soulbound");
    }

    function safeTransferFrom(address, address, uint256, bytes memory) external pure {
        revert("PBFoundingHolder: soulbound");
    }

    function approve(address, uint256) external pure {
        revert("PBFoundingHolder: soulbound");
    }

    function setApprovalForAll(address, bool) external pure {
        revert("PBFoundingHolder: soulbound");
    }

    // ─── ERC-721 reads ──────────────────────────────────────────────────
    function totalSupply() external view returns (uint256) {
        return totalMinted;
    }

    function balanceOf(address account) external view returns (uint256) {
        require(account != address(0), "PBFoundingHolder: zero address");
        return _balances[account];
    }

    function ownerOf(uint256 tokenId) public view returns (address) {
        address tokenOwner = _owners[tokenId];
        require(tokenOwner != address(0), "PBFoundingHolder: nonexistent token");
        return tokenOwner;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        require(_owners[tokenId] != address(0), "PBFoundingHolder: nonexistent token");
        return address(0); // approvals can never exist on a soulbound token
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    // ─── Metadata ───────────────────────────────────────────────────────
    function tokenURI(uint256 tokenId) external view returns (string memory) {
        require(_owners[tokenId] != address(0), "PBFoundingHolder: nonexistent token");
        return string(abi.encodePacked(baseURI, _toString(tokenId), ".json"));
    }

    // ─── ERC-165 ────────────────────────────────────────────────────────
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7  // ERC-165
            || interfaceId == 0x80ac58cd  // ERC-721
            || interfaceId == 0x5b5e139f; // ERC-721 metadata
    }

    // ─── Helpers ────────────────────────────────────────────────────────
    function _toString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + uint256(value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}
