// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// Everything two parties agree on. The contract never stores it: it stores only the hash,
/// and every call brings the terms back. `job` is the id of the signed job event off-chain.
struct Terms {
    address client;
    address worker;
    address payer; // whose tokens are locked: the client itself, or an owner who gave the client a mandate
    address token;
    address arbiter;
    address finder; // whoever brought the two together; address(0) for nobody
    uint128 price; // what the worker receives for a fully accepted job. Nothing is deducted from it.
    uint128 workerBond;
    uint128 arbiterFee; // reserved by the payer, paid only if there is a ruling, borne by the loser
    uint16 finderBps; // paid by the payer on top of the price
    uint40 openBy;
    uint40 deliverBy;
    uint32 reviewWindow;
    uint32 replyWindow;
    uint32 rulingWindow;
    bool passable; // may the worker hand the job to someone else?
    bytes32 job;
}

/// @title AgentsContact escrow
/// @notice Holds the money of one job between any two keys, human or machine.
///         No owner, no admin, no fee, no upgrade, no pause.
///
///         Two rules explain every timeout in this file:
///           1. Silence accepts the last thing the other side said.
///           2. Every state has a deadline after which anyone may call poke(), so money cannot get stuck.
contract Escrow is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum State { None, Active, Delivered, Disputed, Arbitrated, Closed }
    enum Act { Deliver, Quit, Release, Object, Counter, Raise, Escalate }

    struct Deal {
        State state;
        bool workerTurn;
        uint16 offer; // client's standing proposal, bps of the price
        uint16 ask; // worker's standing proposal, bps of the price
        uint16 share; // what the worker finally got, once closed
        uint32 seq; // signature nonce: moves with every transition
        uint40 openedAt;
        uint40 timer;
        address worker; // may change through pass()
        bytes32 deliverable;
    }

    struct Mandate {
        uint128 perDeal;
        uint128 remaining;
        uint40 until;
    }

    uint256 internal constant BPS = 10_000;
    uint256 public constant MIN_STEP = 100; // a counter-proposal must move at least 1%
    uint256 public constant MIN_WINDOW = 5 minutes;
    uint256 public constant MAX_WINDOW = 180 days;
    uint256 public constant MAX_HORIZON = 730 days;
    uint256 public constant MAX_FINDER_BPS = 1_000;

    bytes32 public constant TERMS_TYPEHASH = keccak256(
        "Terms(address client,address worker,address payer,address token,address arbiter,address finder,uint128 price,uint128 workerBond,uint128 arbiterFee,uint16 finderBps,uint40 openBy,uint40 deliverBy,uint32 reviewWindow,uint32 replyWindow,uint32 rulingWindow,bool passable,bytes32 job)"
    );
    bytes32 public constant ACTION_TYPEHASH = keccak256("Action(bytes32 deal,uint8 act,uint16 share,bytes32 data,uint32 seq)");
    bytes32 public constant SETTLE_TYPEHASH = keccak256("Settle(bytes32 deal,uint16 share,uint32 seq)");
    bytes32 public constant PASS_TYPEHASH = keccak256("Pass(bytes32 deal,address next,uint32 seq)");

    mapping(bytes32 => Deal) internal _deals;
    mapping(address owner => mapping(address agent => mapping(address token => Mandate))) public mandates;
    mapping(address token => mapping(address account => uint256)) public owed;

    event Opened(bytes32 indexed deal, bytes32 indexed job, address indexed worker, Terms terms);
    event Moved(bytes32 indexed deal, Act act, address by, uint16 share, bytes32 data);
    event Passed(bytes32 indexed deal, address from, address to);
    event Closed(bytes32 indexed deal, bytes32 indexed job, uint16 share, uint256 toWorker, uint256 toPayer, uint256 toFinder);
    event Voided(bytes32 indexed deal, address by);
    event Granted(address indexed owner, address indexed agent, address token, uint128 perDeal, uint128 total, uint40 until);

    constructor() EIP712("AgentsContact", "1") {}

    // ───────────────────────────── owner → agent budgets ─────────────────────────────

    /// @notice Let `agent` hire with your tokens, inside limits. The agent never holds the money.
    ///         Your ERC-20 allowance to this contract is still needed. Overwrites any earlier mandate.
    function grant(address agent, address token, uint128 perDeal, uint128 total, uint40 until) external {
        mandates[msg.sender][agent][token] = Mandate(perDeal, total, until);
        emit Granted(msg.sender, agent, token, perDeal, total, until);
    }

    /// @notice Stop an agent from starting new deals. Deals already open keep their promises to the worker.
    function revoke(address agent, address token) external {
        delete mandates[msg.sender][agent][token];
        emit Granted(msg.sender, agent, token, 0, 0, 0);
    }

    // ───────────────────────────── opening ─────────────────────────────

    /// @notice Lock the money and start the job, in one transaction. Anyone may send it if both
    ///         signatures are present; a party that sends it itself may leave its own signature empty.
    function open(Terms calldata t, bytes calldata clientSig, bytes calldata workerSig)
        external
        nonReentrant
        returns (bytes32 id)
    {
        id = hashTerms(t);
        Deal storage d = _deals[id];
        require(d.state == State.None, "deal already opened or voided");
        _checkTerms(t);
        bytes32 digest = _hashTypedDataV4(id);
        _auth(t.client, digest, clientSig, "client signature invalid");
        _auth(t.worker, digest, workerSig, "worker signature invalid");

        uint256 cost = lockedByPayer(t);
        if (t.payer != t.client) {
            Mandate storage m = mandates[t.payer][t.client][t.token];
            require(block.timestamp <= m.until, "mandate missing or expired");
            require(cost <= m.perDeal, "above the mandate's per-deal limit");
            require(cost <= m.remaining, "above the mandate's remaining budget");
            m.remaining -= uint128(cost);
        }

        d.state = State.Active;
        d.worker = t.worker;
        d.openedAt = uint40(block.timestamp);
        d.timer = t.deliverBy;
        emit Opened(id, t.job, t.worker, t);

        _pull(t.token, t.payer, cost);
        _pull(t.token, t.worker, t.workerBond);
    }

    /// @notice Withdraw your signature from terms that were not opened yet.
    function void(Terms calldata t) external {
        bytes32 id = hashTerms(t);
        require(msg.sender == t.client || msg.sender == t.worker, "not a party");
        require(_deals[id].state == State.None, "already opened");
        _deals[id].state = State.Closed;
        emit Voided(id, msg.sender);
    }

    // ───────────────────────────── moving ─────────────────────────────

    /// @notice One move by one party. Send it yourself with an empty signature, or let anyone relay it.
    /// @param share bps of the price the worker should get (Object, Counter, Raise, Escalate)
    /// @param data  hash of the deliverable (Deliver) or of the reason; free otherwise
    function act(Terms calldata t, Act a, uint16 share, bytes32 data, bytes calldata sig) external nonReentrant {
        (bytes32 id, Deal storage d) = _load(t);
        bool byWorker = a == Act.Escalate ? d.workerTurn : (a == Act.Deliver || a == Act.Quit || a == Act.Counter);
        address who = byWorker ? d.worker : t.client;
        bytes32 h = keccak256(abi.encode(ACTION_TYPEHASH, id, a, share, data, d.seq));
        _auth(who, _hashTypedDataV4(h), sig, "not signed by the party whose move this is");
        d.seq++;
        emit Moved(id, a, who, share, data);

        if (a == Act.Release) {
            require(d.state != State.Arbitrated, "the arbiter decides now");
            return _close(t, id, d, BPS, 0, 0, 0);
        }
        require(block.timestamp <= d.timer, "deadline passed: call poke()");
        require(share <= BPS, "share is in bps, 0 to 10000");

        if (a == Act.Deliver) {
            require(d.state == State.Active, "nothing to deliver in this state");
            d.state = State.Delivered;
            d.deliverable = data;
            d.timer = uint40(block.timestamp + t.reviewWindow);
        } else if (a == Act.Quit) {
            require(d.state == State.Active, "can only quit before delivering");
            // Saying "I can't" early is cheap, saying it late is not: the bond melts linearly.
            uint256 elapsed = block.timestamp - d.openedAt;
            uint256 span = t.deliverBy - d.openedAt;
            _close(t, id, d, 0, uint256(t.workerBond) * elapsed / span, 0, 0);
        } else if (a == Act.Object) {
            require(d.state == State.Delivered, "nothing delivered to object to");
            require(share < BPS, "to accept in full use Release");
            d.state = State.Disputed;
            d.offer = share;
            d.ask = uint16(BPS);
            _turn(t, d, true);
        } else {
            require(d.state == State.Disputed, "no dispute open");
            require(byWorker == d.workerTurn, "not your turn");
            // Meeting or crossing the other side's standing proposal accepts it.
            if (byWorker ? share <= d.offer : share >= d.ask) {
                return _close(t, id, d, byWorker ? d.offer : d.ask, 0, 0, 0);
            }
            if (a == Act.Escalate) {
                // Last proposals are final. The arbiter may only choose one of the two.
                require(byWorker ? share <= d.ask : share >= d.offer, "a final proposal cannot be harsher than your last");
                if (byWorker) d.ask = share; else d.offer = share;
                d.state = State.Arbitrated;
                d.timer = uint40(block.timestamp + t.rulingWindow);
            } else {
                require(
                    byWorker ? share + MIN_STEP <= d.ask : share >= d.offer + MIN_STEP,
                    "move at least 1% towards the other side, or Escalate"
                );
                if (byWorker) d.ask = share; else d.offer = share;
                _turn(t, d, !byWorker);
            }
        }
    }

    /// @notice Both parties agree on a split. Works at any time before arbitration.
    function settle(Terms calldata t, uint16 share, bytes calldata clientSig, bytes calldata workerSig) external nonReentrant {
        (bytes32 id, Deal storage d) = _load(t);
        require(d.state != State.Arbitrated, "the arbiter decides now");
        require(share <= BPS, "share is in bps, 0 to 10000");
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(SETTLE_TYPEHASH, id, share, d.seq)));
        _auth(t.client, digest, clientSig, "client signature invalid");
        _auth(d.worker, digest, workerSig, "worker signature invalid");
        d.seq++;
        _close(t, id, d, share, 0, 0, 0);
    }

    /// @notice Hand the whole job to someone else. Same price, same deadline; the bond changes hands.
    function pass(Terms calldata t, address next, bytes calldata workerSig, bytes calldata nextSig) external nonReentrant {
        (bytes32 id, Deal storage d) = _load(t);
        require(d.state == State.Active && block.timestamp <= d.timer, "can only pass an active job");
        require(t.passable, "these terms do not allow passing");
        require(next != t.client && next != t.arbiter && next != t.payer && next != address(0), "cannot pass to this address");
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(PASS_TYPEHASH, id, next, d.seq)));
        address from = d.worker;
        _auth(from, digest, workerSig, "worker signature invalid");
        _auth(next, digest, nextSig, "next worker signature invalid");
        d.seq++;
        d.worker = next;
        emit Passed(id, from, next);
        _pull(t.token, next, t.workerBond);
        _pay(t.token, from, t.workerBond);
    }

    /// @notice Anyone may push a deal over a deadline that has passed.
    function poke(Terms calldata t) external nonReentrant {
        (bytes32 id, Deal storage d) = _load(t);
        require(block.timestamp > d.timer, "deadline not reached");
        if (d.state == State.Active) _close(t, id, d, 0, t.workerBond, 0, 0); // never delivered
        else if (d.state == State.Delivered) _close(t, id, d, BPS, 0, 0, 0); // client said nothing
        else if (d.state == State.Disputed) _close(t, id, d, d.workerTurn ? d.offer : d.ask, 0, 0, 0);
        else _close(t, id, d, (uint256(d.offer) + d.ask) / 2, 0, 0, 0); // arbiter said nothing
    }

    /// @param winner 1 = the client's last proposal, 2 = the worker's, 0 = cannot decide (midpoint)
    function rule(Terms calldata t, uint8 winner) external nonReentrant {
        (bytes32 id, Deal storage d) = _load(t);
        require(msg.sender == t.arbiter, "only the arbiter in the terms");
        require(d.state == State.Arbitrated, "not before the arbiter");
        require(winner <= 2, "winner is 0, 1 or 2");
        uint256 share = winner == 1 ? d.offer : winner == 2 ? d.ask : (uint256(d.offer) + d.ask) / 2;
        uint256 workerPays = winner == 1 ? t.arbiterFee : winner == 2 ? 0 : t.arbiterFee / 2;
        _close(t, id, d, share, 0, t.arbiterFee, workerPays);
    }

    /// @notice Collect a payment that could not be delivered (for example to a frozen address).
    function withdraw(address token, address to) external nonReentrant {
        uint256 amount = owed[token][msg.sender];
        owed[token][msg.sender] = 0;
        IERC20(token).safeTransfer(to, amount);
    }

    // ───────────────────────────── reading ─────────────────────────────

    function deals(bytes32 id) external view returns (Deal memory) {
        return _deals[id];
    }

    function hashTerms(Terms calldata t) public pure returns (bytes32) {
        return keccak256(abi.encode(TERMS_TYPEHASH, t));
    }

    function lockedByPayer(Terms calldata t) public pure returns (uint256) {
        return uint256(t.price) + uint256(t.price) * t.finderBps / BPS + t.arbiterFee;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ───────────────────────────── inside ─────────────────────────────

    function _checkTerms(Terms calldata t) internal view {
        require(block.timestamp <= t.openBy, "offer expired");
        require(t.deliverBy > block.timestamp && t.deliverBy <= block.timestamp + MAX_HORIZON, "bad deliverBy");
        require(t.worker != t.client && t.worker != t.payer, "worker cannot be the client");
        require(t.arbiter != address(0) && t.arbiter != t.client && t.arbiter != t.worker && t.arbiter != t.payer, "arbiter must be a third party");
        require(_window(t.reviewWindow) && _window(t.replyWindow) && _window(t.rulingWindow), "windows: 5 minutes to 180 days");
        require(t.finderBps <= MAX_FINDER_BPS && (t.finder != address(0) || t.finderBps == 0), "bad finder share");
        require(t.price > 0, "for unpaid work no escrow is needed");
        require(t.token.code.length > 0, "token is not a contract");
    }

    function _window(uint32 w) internal pure returns (bool) {
        return w >= MIN_WINDOW && w <= MAX_WINDOW;
    }

    function _load(Terms calldata t) internal view returns (bytes32 id, Deal storage d) {
        id = hashTerms(t);
        d = _deals[id];
        require(d.state != State.None, "unknown deal: terms do not match any open deal");
        require(d.state != State.Closed, "deal is closed");
    }

    function _turn(Terms calldata t, Deal storage d, bool worker) internal {
        d.workerTurn = worker;
        d.timer = uint40(block.timestamp + t.replyWindow);
    }

    function _auth(address who, bytes32 digest, bytes calldata sig, string memory err) internal view {
        if (msg.sender == who) return;
        require(SignatureChecker.isValidSignatureNowCalldata(who, digest, sig), err);
    }

    /// Conservation, for every path: toWorker + toPayer + toFinder + fee == lockedByPayer + workerBond
    function _close(
        Terms calldata t,
        bytes32 id,
        Deal storage d,
        uint256 share,
        uint256 bondLost,
        uint256 fee,
        uint256 workerPays
    ) internal {
        address worker = d.worker;
        d.state = State.Closed;
        d.share = uint16(share);
        uint256 pay = uint256(t.price) * share / BPS;
        uint256 toFinder = pay * t.finderBps / BPS;
        uint256 covered = _min(workerPays, pay + t.workerBond - bondLost);
        uint256 toWorker = pay + t.workerBond - bondLost - covered;
        uint256 toPayer = lockedByPayer(t) + t.workerBond - toWorker - toFinder - fee;
        emit Closed(id, t.job, uint16(share), toWorker, toPayer, toFinder);
        _pay(t.token, worker, toWorker);
        _pay(t.token, t.payer, toPayer);
        _pay(t.token, t.finder, toFinder);
        _pay(t.token, t.arbiter, fee);
    }

    function _pull(address token, address from, uint256 amount) internal {
        if (amount == 0) return;
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(from, address(this), amount);
        require(IERC20(token).balanceOf(address(this)) - before == amount, "token takes a cut on transfer");
    }

    /// A recipient that cannot receive must not be able to block the other side.
    function _pay(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (!IERC20(token).trySafeTransfer(to, amount)) owed[token][to] += amount;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
