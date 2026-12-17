// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPBNFTFactoryOwner {
    function owner() external view returns (address);
}

interface IERC721Receiver {
    function onERC721Received(
        address operator,
        address from,
        uint256 tokenId,
        bytes calldata data
    ) external returns (bytes4);
}

/**
 * @title PBCollection
 * @notice ERC-721 collection for one LaunchPad NFT drop. Deployed by
 *         PBNFTFactory as an EIP-1167 minimal-proxy clone of a single
 *         implementation; every parameter is written once by initialize()
 *         and locked thereafter.
 *
 * DROP MECHANICS (spec PB-LAUNCHPAD-NFT-SPEC §2)
 * ──────────────────────────────────────────────
 *   • Fixed supply cap (hard ceiling MAX_SUPPLY = 50,000). Minting stops
 *     permanently at the cap — for everyone, including creator and owner.
 *   • Mint price in ETH, set at initialization; there is NO price setter,
 *     so the price can never change — before or after the window opens.
 *   • Mint window [startTime, endTime), end ≤ start + 180 days.
 *   • Per-wallet limit (default 5) counted per phase, on mints — transfers
 *     never reset it.
 *   • Creator reserve ≤ 10% of cap, counted INSIDE the cap, minted free by
 *     the creator during the window, disclosed on-chain (reserveAmount).
 *   • Optional allowlist phase: an immutable merkle root set at init. While
 *     the allowlist window runs, only proof-carrying wallets mint (at the
 *     allowlist price); the public phase follows. Root == 0 ⇒ no phase.
 *   • Reveal is a one-way, creator-only door: tokenURI serves one shared
 *     placeholder URI until reveal; reveal freezes baseURI forever.
 *
 * MONEY (spec §4 — pull-based, the W0 lesson, without exception)
 * ─────────────────────────────────────────────────────────────
 *   Mint payments split inside the mint transaction into two accrual
 *   buckets — platformFeesOwed (factory fee, 5% default) and
 *   creatorProceedsOwed (the rest) — and NOTHING is transferred during a
 *   mint. A creator whose address cannot receive ETH therefore cannot
 *   brick their own drop's minting; their claim simply reverts until
 *   claimed from a receiver-capable path, and the accrual stays intact.
 *   Split math: fee = total * feeBps / 10_000 (floor); the creator bucket
 *   receives total − fee, so all rounding dust accrues to the creator.
 *   Exact payment is required (msg.value == price * quantity) — no
 *   refunds, because a refund would be a push transfer.
 *
 * ADMIN SURFACE (spec §7 — absence, not policy)
 * ─────────────────────────────────────────────
 *   There is deliberately NO pause, NO price/supply/window/royalty setter,
 *   NO owner mint, NO seize/withdraw-anything path. The factory owner can
 *   only claim the platform's own accrued fees. The creator can only:
 *   mint the disclosed reserve, close the mint early (one-way), update
 *   baseURI until reveal, reveal, and claim their own proceeds.
 */
contract PBCollection {
    // ─── Constants ──────────────────────────────────────────────────────
    uint256 public constant MAX_SUPPLY       = 50_000;
    uint256 public constant MAX_WINDOW       = 180 days;
    uint256 public constant MAX_ROYALTY_BPS  = 1_000; // 10%
    uint256 public constant BPS_BASE         = 10_000;

    // ─── Initialization ─────────────────────────────────────────────────
    bool public initialized;

    struct InitParams {
        address creator;
        string  name;
        string  symbol;
        string  description;
        string  baseURI;         // final metadata root (visible after reveal)
        string  placeholderURI;  // single unrevealed placeholder JSON URI
        string  contractURI_;    // OpenSea collection-level metadata
        uint256 supplyCap;
        uint256 mintPrice;       // wei per token, public phase
        uint256 allowlistPrice;  // wei per token, allowlist phase
        uint64  startTime;
        uint64  endTime;
        uint64  allowlistEndTime; // 0 / unused when allowlistRoot == 0
        uint256 perWalletLimit;
        uint256 reserveAmount;
        uint256 royaltyBps;      // 0..1000, immutable
        bytes32 allowlistRoot;   // 0 ⇒ no allowlist phase
    }

    // ─── Drop parameters (written once by initialize) ───────────────────
    address public factory;
    address public creator;
    string  public name;
    string  public symbol;
    string  public description;
    string  public baseURI;
    string  public placeholderURI;
    string  private _contractURI;
    uint256 public supplyCap;
    uint256 public mintPrice;
    uint256 public allowlistPrice;
    uint64  public startTime;
    uint64  public endTime;
    uint64  public allowlistEndTime;
    uint256 public perWalletLimit;
    uint256 public reserveAmount;
    uint256 public royaltyBps;
    bytes32 public allowlistRoot;
    // Platform fee snapshotted from the factory at creation: a later
    // factory fee change applies to future drops only, never to this one.
    uint256 public platformFeeBps;

    // ─── Live state ─────────────────────────────────────────────────────
    uint256 public totalMinted;    // public + allowlist + reserve, ≤ cap
    uint256 public reserveMinted;
    bool    public revealed;
    bool    public mintClosed;

    mapping(address => uint256) public publicMinted;
    mapping(address => uint256) public allowlistMinted;

    // ─── Money buckets (pull-based) ─────────────────────────────────────
    uint256 public creatorProceedsOwed;
    uint256 public platformFeesOwed;

    // ─── ERC-721 state ──────────────────────────────────────────────────
    mapping(uint256 => address) private _owners;
    mapping(address => uint256) private _balances;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;

    // ─── Reentrancy guard (mint + claims) ───────────────────────────────
    // Armed to 1 by initialize() (and by the implementation's constructor):
    // a declaration initializer alone would never run for clones, whose
    // storage starts zeroed — the lock must be set on the init path.
    uint256 private _lock;
    modifier nonReentrant() {
        require(_lock == 1, "PBCollection: reentrant call");
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyCreator() {
        require(msg.sender == creator, "PBCollection: not creator");
        _;
    }

    // ─── Events ─────────────────────────────────────────────────────────
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId);
    event ApprovalForAll(address indexed owner, address indexed operator, bool approved);
    event Mint(address indexed minter, uint256 indexed tokenId, uint256 pricePaid);
    event MintClosed(address indexed creator);
    event BaseURIUpdated(string newBaseURI);
    event Revealed(address indexed creator, string baseURI);
    event CreatorProceedsClaimed(address indexed creator, uint256 amount);
    event PlatformFeesClaimed(address indexed owner, uint256 amount);

    // The implementation contract itself is born initialized, so it can
    // never be initialized (or used) directly — only clones can.
    constructor() {
        initialized = true;
        _lock = 1;
    }

    // ─── Initialization (called once by the factory, same tx as clone) ──
    function initialize(InitParams calldata p, uint256 _platformFeeBps) external {
        require(!initialized, "PBCollection: already initialized");
        require(p.creator != address(0), "PBCollection: zero creator");
        require(p.supplyCap >= 1 && p.supplyCap <= MAX_SUPPLY, "PBCollection: bad supply cap");
        require(p.reserveAmount * 10 <= p.supplyCap, "PBCollection: reserve over 10%");
        require(p.startTime < p.endTime, "PBCollection: bad window");
        require(p.endTime <= p.startTime + MAX_WINDOW, "PBCollection: window over 180 days");
        require(p.perWalletLimit >= 1, "PBCollection: bad per-wallet limit");
        require(p.royaltyBps <= MAX_ROYALTY_BPS, "PBCollection: royalty over 10%");
        if (p.allowlistRoot != bytes32(0)) {
            require(
                p.allowlistEndTime > p.startTime && p.allowlistEndTime <= p.endTime,
                "PBCollection: bad allowlist window"
            );
        }

        initialized     = true;
        _lock           = 1;
        factory         = msg.sender;
        creator         = p.creator;
        name            = p.name;
        symbol          = p.symbol;
        description     = p.description;
        baseURI         = p.baseURI;
        placeholderURI  = p.placeholderURI;
        _contractURI    = p.contractURI_;
        supplyCap       = p.supplyCap;
        mintPrice       = p.mintPrice;
        allowlistPrice  = p.allowlistPrice;
        startTime       = p.startTime;
        endTime         = p.endTime;
        allowlistEndTime = p.allowlistEndTime;
        perWalletLimit  = p.perWalletLimit;
        reserveAmount   = p.reserveAmount;
        royaltyBps      = p.royaltyBps;
        allowlistRoot   = p.allowlistRoot;
        platformFeeBps  = _platformFeeBps;
    }

    // ─── Phases ─────────────────────────────────────────────────────────
    function allowlistActive() public view returns (bool) {
        return allowlistRoot != bytes32(0) && block.timestamp < allowlistEndTime;
    }

    function mintOpen() public view returns (bool) {
        return !mintClosed
            && block.timestamp >= startTime
            && block.timestamp < endTime
            && totalMinted < supplyCap;
    }

    function remainingSupply() public view returns (uint256) {
        return supplyCap - totalMinted;
    }

    // ─── Minting ────────────────────────────────────────────────────────
    /**
     * @notice Public-phase mint. Exact payment required.
     * @dev While an allowlist phase is running, public mint is closed —
     *      the allowlist goes first, the public phase follows it.
     */
    function mint(uint256 quantity) external payable nonReentrant {
        require(!allowlistActive(), "PBCollection: allowlist phase");
        _requireMintable(quantity);
        require(
            publicMinted[msg.sender] + quantity <= perWalletLimit,
            "PBCollection: per-wallet limit"
        );
        publicMinted[msg.sender] += quantity;
        _mintPaid(msg.sender, quantity, mintPrice);
    }

    /**
     * @notice Allowlist-phase mint with a merkle proof for msg.sender.
     *         Leaf = keccak256(abi.encodePacked(account)); pairs sorted.
     */
    function mintAllowlist(uint256 quantity, bytes32[] calldata proof)
        external
        payable
        nonReentrant
    {
        require(allowlistRoot != bytes32(0), "PBCollection: no allowlist");
        require(allowlistActive(), "PBCollection: allowlist phase over");
        _requireMintable(quantity);
        require(
            allowlistMinted[msg.sender] + quantity <= perWalletLimit,
            "PBCollection: per-wallet limit"
        );
        bytes32 leaf = keccak256(abi.encodePacked(msg.sender));
        require(_verifyProof(proof, leaf), "PBCollection: not allowlisted");
        allowlistMinted[msg.sender] += quantity;
        _mintPaid(msg.sender, quantity, allowlistPrice);
    }

    /**
     * @notice Mint the disclosed creator reserve — free, creator only,
     *         inside the cap, during the window.
     */
    function mintReserve(address to, uint256 quantity) external onlyCreator nonReentrant {
        require(to != address(0), "PBCollection: zero recipient");
        require(quantity > 0, "PBCollection: zero quantity");
        require(!mintClosed, "PBCollection: mint closed");
        require(
            block.timestamp >= startTime && block.timestamp < endTime,
            "PBCollection: outside window"
        );
        require(
            reserveMinted + quantity <= reserveAmount,
            "PBCollection: reserve exhausted"
        );
        require(totalMinted + quantity <= supplyCap, "PBCollection: sold out");
        reserveMinted += quantity;
        for (uint256 i = 0; i < quantity; i++) {
            _mintOne(to, 0);
        }
    }

    function _requireMintable(uint256 quantity) internal view {
        require(quantity > 0, "PBCollection: zero quantity");
        require(!mintClosed, "PBCollection: mint closed");
        require(block.timestamp >= startTime, "PBCollection: not started");
        require(block.timestamp < endTime, "PBCollection: window ended");
        require(totalMinted + quantity <= supplyCap, "PBCollection: sold out");
    }

    function _mintPaid(address to, uint256 quantity, uint256 pricePerToken) internal {
        uint256 total = pricePerToken * quantity;
        require(msg.value == total, "PBCollection: exact payment required");
        // Split into accrual buckets. NO transfer happens here — ever.
        uint256 fee = (total * platformFeeBps) / BPS_BASE;
        platformFeesOwed    += fee;
        creatorProceedsOwed += total - fee; // rounding dust → creator bucket
        for (uint256 i = 0; i < quantity; i++) {
            _mintOne(to, pricePerToken);
        }
    }

    function _mintOne(address to, uint256 pricePaid) internal {
        uint256 tokenId = totalMinted + 1; // ids are 1-based, sequential
        totalMinted = tokenId;
        _owners[tokenId] = to;
        _balances[to] += 1;
        emit Transfer(address(0), to, tokenId);
        emit Mint(to, tokenId, pricePaid);
        _checkReceiver(msg.sender, address(0), to, tokenId);
    }

    function _verifyProof(bytes32[] calldata proof, bytes32 leaf) internal view returns (bool) {
        bytes32 computed = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            computed = computed < p
                ? keccak256(abi.encodePacked(computed, p))
                : keccak256(abi.encodePacked(p, computed));
        }
        return computed == allowlistRoot;
    }

    // ─── Creator one-way doors ──────────────────────────────────────────
    /// @notice Permanently close the mint before endTime. One-way.
    function closeMint() external onlyCreator {
        require(!mintClosed, "PBCollection: mint closed");
        mintClosed = true;
        emit MintClosed(msg.sender);
    }

    /// @notice Repoint the (still hidden) final metadata root. This is the
    ///         pre-reveal IPFS migration path. Frozen forever at reveal.
    function setBaseURI(string calldata newBaseURI) external onlyCreator {
        require(!revealed, "PBCollection: metadata frozen");
        baseURI = newBaseURI;
        emit BaseURIUpdated(newBaseURI);
    }

    /// @notice Reveal the collection: tokenURI starts serving per-token
    ///         metadata from baseURI, and baseURI freezes permanently.
    function reveal() external onlyCreator {
        require(!revealed, "PBCollection: already revealed");
        revealed = true;
        emit Revealed(msg.sender, baseURI);
    }

    // ─── Claims (pull-based; CEI; failed sends revert, accrual intact) ──
    function claimCreatorProceeds() external onlyCreator nonReentrant {
        uint256 amount = creatorProceedsOwed;
        require(amount > 0, "PBCollection: nothing to claim");
        creatorProceedsOwed = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBCollection: claim failed");
        emit CreatorProceedsClaimed(msg.sender, amount);
    }

    /// @notice Claim the platform's accrued mint fees. Only the CURRENT
    ///         factory owner (the cold LaunchPad key) may call this.
    function claimPlatformFees() external nonReentrant {
        require(
            msg.sender == IPBNFTFactoryOwner(factory).owner(),
            "PBCollection: not factory owner"
        );
        uint256 amount = platformFeesOwed;
        require(amount > 0, "PBCollection: nothing to claim");
        platformFeesOwed = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "PBCollection: claim failed");
        emit PlatformFeesClaimed(msg.sender, amount);
    }

    // ─── Metadata ───────────────────────────────────────────────────────
    function tokenURI(uint256 tokenId) external view returns (string memory) {
        require(_owners[tokenId] != address(0), "PBCollection: nonexistent token");
        if (!revealed) return placeholderURI;
        return string(abi.encodePacked(baseURI, _toString(tokenId), ".json"));
    }

    function contractURI() external view returns (string memory) {
        return _contractURI;
    }

    // ─── ERC-2981 ───────────────────────────────────────────────────────
    /// @notice Royalty signal for marketplaces: the creator, at the
    ///         royaltyBps fixed at launch. (A signal, not a law — venues
    ///         choose whether to honor it. See spec §4.)
    function royaltyInfo(uint256 tokenId, uint256 salePrice)
        external
        view
        returns (address receiver, uint256 royaltyAmount)
    {
        require(_owners[tokenId] != address(0), "PBCollection: nonexistent token");
        return (creator, (salePrice * royaltyBps) / BPS_BASE);
    }

    // ─── ERC-721 ────────────────────────────────────────────────────────
    function totalSupply() external view returns (uint256) {
        return totalMinted;
    }

    function balanceOf(address account) external view returns (uint256) {
        require(account != address(0), "PBCollection: zero address");
        return _balances[account];
    }

    function ownerOf(uint256 tokenId) public view returns (address) {
        address tokenOwner = _owners[tokenId];
        require(tokenOwner != address(0), "PBCollection: nonexistent token");
        return tokenOwner;
    }

    function approve(address to, uint256 tokenId) external {
        address tokenOwner = ownerOf(tokenId);
        require(
            msg.sender == tokenOwner || _operatorApprovals[tokenOwner][msg.sender],
            "PBCollection: not authorized"
        );
        _tokenApprovals[tokenId] = to;
        emit Approval(tokenOwner, to, tokenId);
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        require(_owners[tokenId] != address(0), "PBCollection: nonexistent token");
        return _tokenApprovals[tokenId];
    }

    function setApprovalForAll(address operator, bool approved) external {
        _operatorApprovals[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    function isApprovedForAll(address account, address operator) external view returns (bool) {
        return _operatorApprovals[account][operator];
    }

    function transferFrom(address from, address to, uint256 tokenId) public {
        require(_isAuthorized(from, tokenId), "PBCollection: not authorized");
        _transfer(from, to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        safeTransferFrom(from, to, tokenId, "");
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public {
        require(_isAuthorized(from, tokenId), "PBCollection: not authorized");
        _transfer(from, to, tokenId);
        _checkReceiver(msg.sender, from, to, tokenId, data);
    }

    function _isAuthorized(address from, uint256 tokenId) internal view returns (bool) {
        address tokenOwner = _owners[tokenId];
        return tokenOwner != address(0)
            && from == tokenOwner
            && (msg.sender == tokenOwner
                || _tokenApprovals[tokenId] == msg.sender
                || _operatorApprovals[tokenOwner][msg.sender]);
    }

    function _transfer(address from, address to, uint256 tokenId) internal {
        require(to != address(0), "PBCollection: transfer to zero address");
        delete _tokenApprovals[tokenId];
        _balances[from] -= 1;
        _balances[to]   += 1;
        _owners[tokenId] = to;
        emit Transfer(from, to, tokenId);
    }

    function _checkReceiver(
        address operator,
        address from,
        address to,
        uint256 tokenId
    ) internal {
        _checkReceiver(operator, from, to, tokenId, "");
    }

    function _checkReceiver(
        address operator,
        address from,
        address to,
        uint256 tokenId,
        bytes memory data
    ) internal {
        if (to.code.length > 0) {
            try IERC721Receiver(to).onERC721Received(operator, from, tokenId, data)
                returns (bytes4 retval)
            {
                require(
                    retval == IERC721Receiver.onERC721Received.selector,
                    "PBCollection: receiver rejected"
                );
            } catch {
                revert("PBCollection: receiver rejected");
            }
        }
    }

    // ─── ERC-165 ────────────────────────────────────────────────────────
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7  // ERC-165
            || interfaceId == 0x80ac58cd  // ERC-721
            || interfaceId == 0x5b5e139f  // ERC-721 metadata
            || interfaceId == 0x2a55205a; // ERC-2981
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
