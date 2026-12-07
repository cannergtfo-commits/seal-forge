// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title Seal Forge tournament escrow
/// @notice Holds tournament buy-ins (BzB or native POL), creator-funded prize pools and
///         ERC-1155 card prizes. Players pull their own prizes or refunds.
/// @dev Trust model:
///      - Non-upgradeable. Nobody (owner included) can withdraw player or creator funds.
///      - The owner can only rotate the results signer (old signers are retired forever),
///        pause NEW tournament creation, and veto a result during its review window, and
///        nothing else. Every owner power can only ever lead to a 100% refund, never a payout.
///      - Each tournament is bound to the signer that was live when it was created. Rotating
///        the signer never hands an existing tournament to the new key: tournaments whose
///        signer is retired stop taking joins and open refunds instead.
///      - The results signer (the game server) decides placements, but only among wallets
///        that actually joined, each at most once. Because a signer-key holder can also buy a
///        seat, a finalized result is claimable only after `resultDelay`; during that window the
///        owner can veto it, which cancels the tournament and refunds everyone in full.
///      - If results are not finalized inside the play window, or the tournament is
///        underfilled at start, everyone can refund and the creator can reclaim.
contract TournamentEscrow is ReentrancyGuard, EIP712, Ownable2Step {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_PLACES = 8;
    uint256 public constant MAX_PLAYERS = 64;
    uint256 public constant MAX_CARD_PRIZES = 8;
    uint256 public constant MAX_JOINER_BONUSES = 2;
    uint256 public constant MAX_FEE_BPS = 500;
    uint256 public constant MAX_CARD_CONTRACTS = 8;
    uint64 public constant MIN_PLAY_WINDOW = 1 hours;
    uint64 public constant MAX_PLAY_WINDOW = 14 days;
    uint64 public constant MAX_START_DELAY = 30 days;

    bytes32 public constant RESULT_TYPEHASH = keccak256("Result(uint256 tournamentId,address[] winners)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Cancel(uint256 tournamentId)");

    enum Status {
        None,
        Open,
        Finalized,
        Cancelled
    }

    struct Config {
        address token; // address(0) = native POL, otherwise must be `bzb`
        uint128 buyIn;
        uint128 guaranteed; // creator-funded prize pool, deposited at creation
        uint16 maxPlayers;
        uint16 minPlayers;
        bool buyInsToPool; // false: buy-ins go to the creator (host) after finalize
        uint64 startTime; // joins close here
        uint64 playWindow; // results must be finalized before startTime + playWindow
        uint16[] splitBps; // prize share per place, index 0 = champion, sums to 10_000
    }

    struct CardPrize {
        address nft;
        uint256 id;
        uint256 amount;
        uint8 place; // index into splitBps
    }

    struct JoinerBonus {
        address nft;
        uint256 id;
        uint256 amountEach; // every entrant can claim this many after the tournament is finalized
    }

    struct Tournament {
        address creator;
        address token;
        uint128 buyIn;
        uint128 guaranteed;
        uint128 pool; // set at finalize
        uint128 hostTake; // set at finalize
        uint16 maxPlayers;
        uint16 minPlayers;
        uint16 joined;
        bool buyInsToPool;
        bool hostClaimed; // creator took host take / leftovers, or reclaimed after a refund state
        Status status;
        uint64 startTime;
        uint64 playWindow;
    }

    IERC20 public immutable bzb;
    uint16 public immutable feeBps;
    address public immutable feeRecipient;
    /// @notice Seconds between finalize and the first claim; the owner may veto (refund) inside it.
    uint64 public immutable resultDelay;
    uint64 public constant MAX_RESULT_DELAY = 7 days;

    address public resultsSigner;
    bool public creationPaused;
    uint256 public nextId = 1;

    mapping(address => bool) public cardContract;
    mapping(address => bool) public retiredSigner;
    mapping(address => uint256) public feesAccrued; // token => amount

    mapping(uint256 => Tournament) internal _t;
    mapping(uint256 => uint16[]) internal _split;
    mapping(uint256 => CardPrize[]) internal _cards;
    mapping(uint256 => JoinerBonus[]) internal _bonus;
    mapping(uint256 => address[]) internal _winners;

    mapping(uint256 => mapping(address => bool)) public isEntrant;
    mapping(uint256 => mapping(address => bool)) public refunded;
    mapping(uint256 => mapping(address => bool)) public bonusClaimed;
    mapping(uint256 => mapping(uint256 => bool)) public placeClaimed;

    /// @notice The results signer bound to each tournament at creation.
    mapping(uint256 => address) public signerOf;
    /// @notice When claims open for a finalized tournament (finalize time + resultDelay).
    mapping(uint256 => uint64) public claimableAt;
    /// @notice Platform fee booked at finalize; credited to feesAccrued only once claims open.
    mapping(uint256 => uint256) public feeOf;
    mapping(uint256 => bool) public feeSettled;
    /// @notice Bitmask of places whose token prize was claimed without its cards (claimTokensOnly); cards wait for claimCards.
    mapping(uint256 => uint256) public cardsPending;

    bool private _acceptingCards;

    /// @dev The full config (split, cards, timing) is readable with getTournament(id).
    event TournamentCreated(uint256 indexed id, address indexed creator, address token, uint256 buyIn, uint256 guaranteed, uint16 maxPlayers);
    event Joined(uint256 indexed id, address indexed player, uint256 paid);
    event Finalized(uint256 indexed id, address[] winners, uint256 pool, uint256 hostTake, uint256 fee);
    event PrizeClaimed(uint256 indexed id, address indexed player, uint256 place, uint256 amount);
    event CardsClaimed(uint256 indexed id, address indexed player, uint256 places);
    event BonusClaimed(uint256 indexed id, address indexed player);
    event HostClaimed(uint256 indexed id, address indexed creator, uint256 amount);
    event Refunded(uint256 indexed id, address indexed player, uint256 amount);
    event Reclaimed(uint256 indexed id, address indexed creator, uint256 amount);
    event Cancelled(uint256 indexed id, bool bySigner);
    event FeesClaimed(address indexed token, uint256 amount);
    event ResultsSignerChanged(address indexed previous, address indexed next);
    event CreationPaused(bool paused);
    event ResultVetoed(uint256 indexed id);
    event FeeSettled(uint256 indexed id, address indexed token, uint256 fee);

    error BadConfig();
    error BadToken();
    error BadValue();
    error NotOpen();
    error JoinClosed();
    error Full();
    error AlreadyJoined();
    error NotEntrant();
    error NotRefundable();
    error AlreadyDone();
    error NotCreator();
    error BadResult();
    error BadSignature();
    error NothingToClaim();
    error TransferFailed();
    error Paused();
    error CardsRejected();
    error ResultPending();

    constructor(address bzb_, address resultsSigner_, address owner_, address[] memory cards_, uint16 feeBps_, address feeRecipient_, uint64 resultDelay_)
        EIP712("SealForgeTournaments", "1")
        Ownable(owner_)
    {
        if (bzb_ == address(0) || resultsSigner_ == address(0)) revert BadConfig();
        if (feeBps_ > MAX_FEE_BPS || (feeBps_ > 0 && feeRecipient_ == address(0))) revert BadConfig();
        if (cards_.length == 0 || cards_.length > MAX_CARD_CONTRACTS) revert BadConfig();
        if (resultDelay_ > MAX_RESULT_DELAY) revert BadConfig();
        resultDelay = resultDelay_;
        bzb = IERC20(bzb_);
        resultsSigner = resultsSigner_;
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
        for (uint256 i = 0; i < cards_.length; i++) {
            if (cards_[i] == address(0)) revert BadConfig();
            cardContract[cards_[i]] = true;
        }
        emit ResultsSignerChanged(address(0), resultsSigner_);
    }

    /* ------------------------------------------------------------------ admin */

    /// @notice Rotate the results signer. The previous signer is retired forever (no A->B->A).
    function setResultsSigner(address next) external onlyOwner {
        if (next == address(0) || next == resultsSigner || retiredSigner[next]) revert BadConfig();
        address previous = resultsSigner;
        retiredSigner[previous] = true;
        resultsSigner = next;
        emit ResultsSignerChanged(previous, next);
    }

    /// @notice Stop new tournaments. Never affects joins, claims, refunds or reclaims of existing ones.
    function setCreationPaused(bool paused) external onlyOwner {
        creationPaused = paused;
        emit CreationPaused(paused);
    }

    /// @notice Veto a finalized result while it is still under review. The tournament becomes
    ///         Cancelled: every entrant refunds 100% and the creator reclaims the pool and cards.
    ///         No fee is taken. This can never send funds to the owner.
    function vetoResult(uint256 id) external nonReentrant onlyOwner {
        Tournament storage t = _t[id];
        if (t.status != Status.Finalized || block.timestamp >= claimableAt[id]) revert NotOpen();
        t.status = Status.Cancelled;
        t.pool = 0;
        t.hostTake = 0;
        feeOf[id] = 0;
        emit ResultVetoed(id);
        emit Cancelled(id, false);
    }

    /// @dev Renouncing would freeze signer rotation; keep ownership explicit.
    function renounceOwnership() public pure override {
        revert BadConfig();
    }

    /* ------------------------------------------------------------------ create */

    function createTournament(Config calldata cfg, CardPrize[] calldata cards, JoinerBonus[] calldata bonuses)
        external
        payable
        nonReentrant
        returns (uint256 id)
    {
        if (creationPaused) revert Paused();
        _checkConfig(cfg, cards, bonuses);

        id = nextId++;
        Tournament storage t = _t[id];
        t.creator = msg.sender;
        t.token = cfg.token;
        t.buyIn = cfg.buyIn;
        t.guaranteed = cfg.guaranteed;
        t.maxPlayers = cfg.maxPlayers;
        t.minPlayers = cfg.minPlayers;
        t.buyInsToPool = cfg.buyInsToPool;
        t.status = Status.Open;
        t.startTime = cfg.startTime;
        t.playWindow = cfg.playWindow;
        signerOf[id] = resultsSigner;
        for (uint256 i = 0; i < cfg.splitBps.length; i++) _split[id].push(cfg.splitBps[i]);
        for (uint256 i = 0; i < cards.length; i++) _cards[id].push(cards[i]);
        for (uint256 i = 0; i < bonuses.length; i++) _bonus[id].push(bonuses[i]);

        emit TournamentCreated(id, msg.sender, cfg.token, cfg.buyIn, cfg.guaranteed, cfg.maxPlayers);

        // Interactions: guaranteed pool, then cards.
        _pullFunds(cfg.token, msg.sender, cfg.guaranteed);
        _acceptingCards = true;
        for (uint256 i = 0; i < cards.length; i++) {
            IERC1155(cards[i].nft).safeTransferFrom(msg.sender, address(this), cards[i].id, cards[i].amount, "");
        }
        for (uint256 i = 0; i < bonuses.length; i++) {
            IERC1155(bonuses[i].nft).safeTransferFrom(msg.sender, address(this), bonuses[i].id, bonuses[i].amountEach * cfg.maxPlayers, "");
        }
        _acceptingCards = false;
    }

    function _checkConfig(Config calldata cfg, CardPrize[] calldata cards, JoinerBonus[] calldata bonuses) internal view {
        if (cfg.token != address(0) && cfg.token != address(bzb)) revert BadToken();
        // uint96 caps keep pool = guaranteed + buyIn * 64 far below uint128.
        if (cfg.buyIn > type(uint96).max || cfg.guaranteed > type(uint96).max) revert BadConfig();
        uint256 places = cfg.splitBps.length;
        if (places == 0 || places > MAX_PLACES) revert BadConfig();
        uint256 sum;
        for (uint256 i = 0; i < places; i++) {
            if (cfg.splitBps[i] == 0) revert BadConfig();
            sum += cfg.splitBps[i];
        }
        if (sum != 10_000) revert BadConfig();
        if (cfg.maxPlayers < 2 || cfg.maxPlayers > MAX_PLAYERS) revert BadConfig();
        uint256 floor = places < 2 ? 2 : places;
        if (cfg.minPlayers < floor || cfg.minPlayers > cfg.maxPlayers) revert BadConfig();
        if (cfg.startTime <= block.timestamp || cfg.startTime > block.timestamp + MAX_START_DELAY) revert BadConfig();
        if (cfg.playWindow < MIN_PLAY_WINDOW || cfg.playWindow > MAX_PLAY_WINDOW) revert BadConfig();
        if (cards.length > MAX_CARD_PRIZES || bonuses.length > MAX_JOINER_BONUSES) revert BadConfig();
        for (uint256 i = 0; i < cards.length; i++) {
            if (!cardContract[cards[i].nft] || cards[i].amount == 0 || cards[i].place >= places) revert BadConfig();
        }
        for (uint256 i = 0; i < bonuses.length; i++) {
            if (!cardContract[bonuses[i].nft] || bonuses[i].amountEach == 0 || bonuses[i].amountEach > 1_000) revert BadConfig();
        }
        if (cfg.buyIn == 0 && cfg.guaranteed == 0 && cards.length == 0 && bonuses.length == 0) revert BadConfig();
        // Host-take mode (buy-ins go to the host): the host must guarantee at least what a minimum field pays in,
        // so a dust prize can never keep the buy-ins (L-2). Card prizes do not count toward this floor.
        if (!cfg.buyInsToPool && cfg.buyIn > 0 && cfg.guaranteed < uint256(cfg.buyIn) * cfg.minPlayers) revert BadConfig();
    }

    /* ------------------------------------------------------------------ cancel */

    /// @notice The creator may cancel before the start time. Entrants then refund themselves.
    function cancel(uint256 id) external nonReentrant {
        Tournament storage t = _t[id];
        if (t.status != Status.Open) revert NotOpen();
        if (msg.sender != t.creator) revert NotCreator();
        if (block.timestamp >= t.startTime) revert JoinClosed();
        t.status = Status.Cancelled;
        emit Cancelled(id, false);
    }

    /// @notice The current results signer, or the tournament's own (unretired) signer, may cancel an
    ///         unfinalized tournament at any time (refunds everyone).
    function cancelWithSignature(uint256 id, bytes calldata signature) external nonReentrant {
        Tournament storage t = _t[id];
        if (t.status != Status.Open) revert NotOpen();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CANCEL_TYPEHASH, id)));
        address bound = signerOf[id];
        address recovered = _recover(digest, signature);
        if (recovered != resultsSigner && (recovered != bound || retiredSigner[bound])) revert BadSignature();
        t.status = Status.Cancelled;
        emit Cancelled(id, true);
    }

    /* ------------------------------------------------------------------ join */

    function join(uint256 id) external payable nonReentrant {
        Tournament storage t = _t[id];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp >= t.startTime) revert JoinClosed();
        if (t.joined >= t.maxPlayers) revert Full();
        if (isEntrant[id][msg.sender]) revert AlreadyJoined();
        if (retiredSigner[signerOf[id]]) revert NotOpen(); // signer rotated away: refunds only
        isEntrant[id][msg.sender] = true;
        t.joined += 1;
        emit Joined(id, msg.sender, t.buyIn);
        _pullFunds(t.token, msg.sender, t.buyIn);
    }

    /* ------------------------------------------------------------------ results */

    function finalize(uint256 id, address[] calldata winners, bytes calldata signature) public nonReentrant {
        _finalize(id, winners, signature);
    }

    /// @notice Submit the signed result (if nobody has yet) and claim the caller's prize in one transaction.
    ///         Only completes when resultDelay is 0 or the result is already past its review window.
    function finalizeAndClaim(uint256 id, address[] calldata winners, bytes calldata signature) external nonReentrant {
        if (_t[id].status == Status.Open) _finalize(id, winners, signature);
        _claim(id, true);
    }

    function _finalize(uint256 id, address[] calldata winners, bytes calldata signature) internal {
        Tournament storage t = _t[id];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp < t.startTime || block.timestamp >= uint256(t.startTime) + t.playWindow) revert BadResult();
        if (t.joined < t.minPlayers) revert BadResult();
        uint256 places = _split[id].length;
        if (winners.length != places) revert BadResult();
        for (uint256 i = 0; i < places; i++) {
            if (!isEntrant[id][winners[i]]) revert BadResult();
            for (uint256 j = 0; j < i; j++) {
                if (winners[j] == winners[i]) revert BadResult();
            }
        }
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(RESULT_TYPEHASH, id, keccak256(abi.encodePacked(winners)))));
        address bound = signerOf[id];
        if (retiredSigner[bound] || _recover(digest, signature) != bound) revert BadSignature();

        uint256 buyIns = uint256(t.buyIn) * t.joined;
        uint256 fee = (buyIns * feeBps) / 10_000;
        uint256 net = buyIns - fee;
        uint256 pool = uint256(t.guaranteed) + (t.buyInsToPool ? net : 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        t.pool = uint128(pool); // bounded by the uint96 caps in _checkConfig
        // forge-lint: disable-next-line(unsafe-typecast)
        t.hostTake = uint128(t.buyInsToPool ? 0 : net);
        t.status = Status.Finalized;
        claimableAt[id] = uint64(block.timestamp) + resultDelay;
        feeOf[id] = fee;
        if (resultDelay == 0) {
            feeSettled[id] = true; // no review window: book the fee now
            if (fee > 0) feesAccrued[t.token] += fee;
        }
        for (uint256 i = 0; i < places; i++) _winners[id].push(winners[i]);
        emit Finalized(id, winners, pool, t.hostTake, fee);
    }

    /* ------------------------------------------------------------------ claims */

    function claim(uint256 id) external nonReentrant {
        _claim(id, true);
    }

    /// @notice Claim only the POL/BzB prize; card prizes for those places wait for claimCards (L-1: a wallet that
    ///         cannot receive ERC-1155 still gets its token prize).
    function claimTokensOnly(uint256 id) external nonReentrant {
        _claim(id, false);
    }

    /// @notice Card prizes left behind by claimTokensOnly.
    function claimCards(uint256 id) external nonReentrant {
        if (_t[id].status != Status.Finalized) revert NotOpen();
        address[] storage winners = _winners[id];
        uint256 pending = cardsPending[id];
        uint256 mine = 0;
        for (uint256 p = 0; p < winners.length; p++) {
            if (winners[p] == msg.sender && pending & (1 << p) != 0) mine |= 1 << p;
        }
        if (mine == 0) revert NothingToClaim();
        cardsPending[id] = pending & ~mine;
        emit CardsClaimed(id, msg.sender, mine);
        _sendCards(id, mine);
    }

    /// @notice Credit a finalized tournament's fee to the fee recipient once its review window is over.
    function settleFee(uint256 id) external nonReentrant {
        if (_t[id].status != Status.Finalized) revert NotOpen();
        _settle(id);
    }

    function _settle(uint256 id) internal {
        if (block.timestamp < claimableAt[id]) revert ResultPending();
        if (feeSettled[id]) return;
        feeSettled[id] = true;
        uint256 fee = feeOf[id];
        address token = _t[id].token;
        emit FeeSettled(id, token, fee);
        if (fee > 0) feesAccrued[token] += fee;
    }

    function _claim(uint256 id, bool withCards) internal {
        Tournament storage t = _t[id];
        if (t.status != Status.Finalized) revert NotOpen();
        _settle(id);
        address[] storage winners = _winners[id];
        uint256 places = winners.length;
        uint256 total = 0;
        uint256 mine = 0; // bitmask of the places paid in this call (places <= 8)
        // Effects first for every place, then all transfers (checks-effects-interactions).
        for (uint256 p = 0; p < places; p++) {
            if (winners[p] != msg.sender || placeClaimed[id][p]) continue;
            placeClaimed[id][p] = true;
            mine |= 1 << p;
            uint256 amount = shareOf(id, p);
            total += amount;
            emit PrizeClaimed(id, msg.sender, p, amount);
        }
        if (mine == 0) revert NothingToClaim();
        if (withCards) _sendCards(id, mine);
        else cardsPending[id] |= mine;
        _pay(t.token, msg.sender, total);
    }

    function _sendCards(uint256 id, uint256 places) internal {
        CardPrize[] storage cards = _cards[id];
        for (uint256 c = 0; c < cards.length; c++) {
            if (places & (1 << cards[c].place) != 0) _sendCard(cards[c].nft, msg.sender, cards[c].id, cards[c].amount);
        }
    }

    /// @notice Each entrant's joiner bonus cards, claimable once the tournament is finalized.
    function claimJoinerBonus(uint256 id) external nonReentrant {
        Tournament storage t = _t[id];
        if (t.status != Status.Finalized) revert NotOpen();
        _settle(id);
        if (!isEntrant[id][msg.sender]) revert NotEntrant();
        JoinerBonus[] storage bonuses = _bonus[id];
        if (bonuses.length == 0 || bonusClaimed[id][msg.sender]) revert NothingToClaim();
        bonusClaimed[id][msg.sender] = true;
        emit BonusClaimed(id, msg.sender);
        for (uint256 i = 0; i < bonuses.length; i++) _sendCard(bonuses[i].nft, msg.sender, bonuses[i].id, bonuses[i].amountEach);
    }

    /// @notice Creator: buy-ins (when they do not fund the pool) plus joiner-bonus cards for empty seats.
    function claimHost(uint256 id) external nonReentrant {
        Tournament storage t = _t[id];
        if (t.status != Status.Finalized) revert NotOpen();
        _settle(id);
        if (msg.sender != t.creator) revert NotCreator();
        if (t.hostClaimed) revert AlreadyDone();
        t.hostClaimed = true;
        uint256 amount = t.hostTake;
        emit HostClaimed(id, msg.sender, amount);
        uint256 empty = uint256(t.maxPlayers) - t.joined;
        if (empty > 0) {
            JoinerBonus[] storage bonuses = _bonus[id];
            for (uint256 i = 0; i < bonuses.length; i++) _sendCard(bonuses[i].nft, msg.sender, bonuses[i].id, bonuses[i].amountEach * empty);
        }
        if (amount > 0) _pay(t.token, msg.sender, amount);
    }

    /* ------------------------------------------------------------------ refunds */

    /// @notice True when the tournament was cancelled (or its result vetoed), underfilled at start,
    ///         not finalized in time, or its bound signer was retired before it was finalized.
    function isRefundable(uint256 id) public view returns (bool) {
        Tournament storage t = _t[id];
        if (t.status == Status.Cancelled) return true;
        if (t.status != Status.Open) return false;
        if (retiredSigner[signerOf[id]]) return true;
        if (block.timestamp >= t.startTime && t.joined < t.minPlayers) return true;
        return block.timestamp >= uint256(t.startTime) + t.playWindow;
    }

    function refund(uint256 id) external nonReentrant {
        if (!isRefundable(id)) revert NotRefundable();
        Tournament storage t = _t[id];
        if (!isEntrant[id][msg.sender]) revert NotEntrant();
        if (refunded[id][msg.sender]) revert AlreadyDone();
        refunded[id][msg.sender] = true;
        emit Refunded(id, msg.sender, t.buyIn);
        if (t.buyIn > 0) _pay(t.token, msg.sender, t.buyIn);
    }

    /// @notice Creator takes back the guaranteed pool and every deposited card when refunds are open.
    function reclaim(uint256 id) external nonReentrant {
        if (!isRefundable(id)) revert NotRefundable();
        Tournament storage t = _t[id];
        if (msg.sender != t.creator) revert NotCreator();
        if (t.hostClaimed) revert AlreadyDone();
        t.hostClaimed = true;
        emit Reclaimed(id, msg.sender, t.guaranteed);
        CardPrize[] storage cards = _cards[id];
        for (uint256 i = 0; i < cards.length; i++) _sendCard(cards[i].nft, msg.sender, cards[i].id, cards[i].amount);
        JoinerBonus[] storage bonuses = _bonus[id];
        for (uint256 i = 0; i < bonuses.length; i++) _sendCard(bonuses[i].nft, msg.sender, bonuses[i].id, bonuses[i].amountEach * t.maxPlayers);
        if (t.guaranteed > 0) _pay(t.token, msg.sender, t.guaranteed);
    }

    function claimFees(address token) external nonReentrant {
        if (msg.sender != feeRecipient) revert NotCreator();
        uint256 amount = feesAccrued[token];
        if (amount == 0) revert NothingToClaim();
        feesAccrued[token] = 0;
        emit FeesClaimed(token, amount);
        _pay(token, msg.sender, amount);
    }

    /* ------------------------------------------------------------------ views */

    function shareOf(uint256 id, uint256 place) public view returns (uint256) {
        uint16[] storage split = _split[id];
        uint256 pool = _t[id].pool;
        if (place >= split.length) return 0;
        if (place > 0) return (pool * split[place]) / 10_000;
        uint256 rest;
        for (uint256 p = 1; p < split.length; p++) rest += (pool * split[p]) / 10_000;
        return pool - rest; // rounding dust goes to the champion
    }

    function getTournament(uint256 id)
        external
        view
        returns (Tournament memory t, uint16[] memory split, CardPrize[] memory cards, JoinerBonus[] memory bonuses, address[] memory winners)
    {
        return (_t[id], _split[id], _cards[id], _bonus[id], _winners[id]);
    }

    function resultDigest(uint256 id, address[] calldata winners) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RESULT_TYPEHASH, id, keccak256(abi.encodePacked(winners)))));
    }

    /* ------------------------------------------------------------------ ERC-1155 receiver */

    function onERC1155Received(address operator, address, uint256, uint256, bytes calldata) external view returns (bytes4) {
        if (!_acceptingCards || operator != address(this) || !cardContract[msg.sender]) revert CardsRejected();
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external pure returns (bytes4) {
        revert CardsRejected();
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == 0x4e2312e0; // ERC165, ERC1155Receiver
    }

    /* ------------------------------------------------------------------ internals */

    /// @dev OZ tryRecover: 65-byte, low-s only; reverts instead of returning address(0).
    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address recovered) {
        ECDSA.RecoverError err;
        (recovered, err,) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || recovered == address(0)) revert BadSignature();
    }

    function _pullFunds(address token, address from, uint256 amount) internal {
        if (token == address(0)) {
            if (msg.value != amount) revert BadValue();
            return;
        }
        if (msg.value != 0) revert BadValue();
        if (amount == 0) return;
        IERC20 erc = IERC20(token);
        uint256 before = erc.balanceOf(address(this));
        erc.safeTransferFrom(from, address(this), amount);
        if (erc.balanceOf(address(this)) - before != amount) revert BadToken(); // fee-on-transfer not supported
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (token == address(0)) {
            (bool ok,) = payable(to).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function _sendCard(address nft, address to, uint256 id, uint256 amount) internal {
        if (amount == 0) return;
        IERC1155(nft).safeTransferFrom(address(this), to, id, amount, "");
    }
}
