// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Escrow, Terms} from "./Escrow.sol";

/// @title AgentsContact jury
/// @notice An arbiter nobody owns. Seats are drawn at random in proportion to stake, votes are sealed,
///         and the only question is binary: which of the two final proposals is closer to fair?
///
///         Why proportional draw: splitting a stake over many identities does not change the odds.
///         Why appeals 3 → 7 → 15 → 31: the chance of a bought majority falls exponentially with seats.
///         Why STAKE >= 4 x FEE: the stake lost by a wrong majority of n always pays back whoever
///         financed the 2n+1 seats that corrected it: 4F(n+1)/2 = F(2n+2) > F(2n+1).
contract Jury is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Checkpoints for Checkpoints.Trace224;

    enum Phase { None, Draw, Vote, Done }

    struct Juror {
        uint32 leaf; // position in the tree, 0 = never joined
        uint32 active; // units that can be drawn
        uint32 pending; // units waiting to mature
        uint32 leaving; // units waiting to exit; can still be slashed
        uint32 locked; // seats in cases not collected yet
        uint40 maturesAt;
        uint40 exitsAt;
    }

    struct Round {
        uint32 drawn;
        uint32[3] votes; // [unused, client's proposal, worker's proposal]
        uint8 ruling;
        address appellant; // who paid for this round (rounds after the first)
    }

    struct Case {
        Phase phase;
        uint8 round;
        uint8 ruling;
        uint40 phaseStart;
        uint64 snapshot;
        uint64 drawBlock;
        uint32 coherent; // seats, over all rounds, that agreed with the final ruling
        uint256 prize; // paid per coherent seat
        address client;
        address worker;
        address payer;
    }

    uint256 public constant ROUNDS = 4;
    uint256 public constant FIRST = 3;
    uint256 internal constant SIZE = 1 << 16; // at most 65,536 jurors
    uint256 internal constant DRAW_DELAY = 4; // blocks between asking for randomness and using it

    Escrow public immutable escrow;
    IERC20 public immutable token;
    uint256 public immutable STAKE; // per seat
    uint256 public immutable FEE; // per seat
    uint256 public immutable VOTE_TIME; // for committing, and again for revealing
    uint256 public immutable APPEAL_TIME;
    uint256 public immutable MATURITY; // waiting time before new stake can be drawn, and before old stake can leave

    uint32 public jurorCount;
    mapping(address => Juror) public jurors;
    mapping(uint256 leaf => address) public jurorAt;
    mapping(uint256 node => Checkpoints.Trace224) internal _tree;
    mapping(bytes32 => Case) public cases;
    mapping(bytes32 => mapping(uint256 round => Round)) internal _rounds;
    mapping(bytes32 => mapping(uint256 round => mapping(address => uint32))) public seats;
    mapping(bytes32 => mapping(uint256 round => mapping(address => bytes32))) public sealedVote;
    mapping(bytes32 => mapping(uint256 round => mapping(address => uint8))) public vote;
    mapping(address => uint256) public earned;

    event Joined(address indexed juror, uint32 units);
    event Leaving(address indexed juror, uint32 units);
    event CaseOpened(bytes32 indexed deal, bytes32 indexed job);
    event Seated(bytes32 indexed deal, uint256 round, address indexed juror);
    event RoundStarted(bytes32 indexed deal, uint256 round, uint32 drawn);
    event Sealed(bytes32 indexed deal, uint256 round, address indexed juror);
    event Voted(bytes32 indexed deal, uint256 round, address indexed juror, uint8 choice);
    event Appealed(bytes32 indexed deal, uint256 round, address by);
    event Decided(bytes32 indexed deal, uint8 ruling, uint256 prizePerSeat);
    event Collected(bytes32 indexed deal, address indexed juror, uint32 won, uint32 lost);

    constructor(Escrow escrow_, IERC20 token_, uint256 fee, uint256 voteTime, uint256 appealTime, uint256 maturity) {
        require(fee > 0 && voteTime > 0 && appealTime > 0, "zero parameter");
        escrow = escrow_;
        token = token_;
        FEE = fee;
        STAKE = 5 * fee;
        VOTE_TIME = voteTime;
        APPEAL_TIME = appealTime;
        MATURITY = maturity;
    }

    // ───────────────────────────── jurors ─────────────────────────────

    /// @notice Offer `units` seats' worth of stake. It can be drawn once it matures (call activate).
    function join(uint32 units) external nonReentrant {
        require(units > 0, "zero units");
        Juror storage j = jurors[msg.sender];
        if (j.leaf == 0) {
            require(jurorCount < SIZE, "jury is full");
            j.leaf = ++jurorCount;
            jurorAt[j.leaf] = msg.sender;
        }
        j.pending += units;
        j.maturesAt = uint40(block.timestamp + MATURITY);
        emit Joined(msg.sender, units);
        token.safeTransferFrom(msg.sender, address(this), units * STAKE);
    }

    function activate(address juror) external {
        Juror storage j = jurors[juror];
        require(j.pending > 0 && block.timestamp >= j.maturesAt, "nothing matured");
        uint32 units = j.pending;
        j.pending = 0;
        j.active += units;
        _add(j.leaf, int256(uint256(units)));
    }

    function leave(uint32 units) external {
        Juror storage j = jurors[msg.sender];
        require(units > 0 && units <= j.active, "not that many active units");
        j.active -= units;
        j.leaving += units;
        j.exitsAt = uint40(block.timestamp + MATURITY);
        _add(j.leaf, -int256(uint256(units)));
        emit Leaving(msg.sender, units);
    }

    /// @notice Take out stake that finished waiting, and everything earned.
    function withdraw() external nonReentrant {
        Juror storage j = jurors[msg.sender];
        uint256 amount = earned[msg.sender];
        earned[msg.sender] = 0;
        if (j.leaving > 0 && block.timestamp >= j.exitsAt) {
            uint32 held = j.locked > j.active ? j.locked - j.active : 0; // seats still being judged
            uint32 out = j.leaving > held ? j.leaving - held : 0;
            j.leaving -= out;
            amount += out * STAKE;
        }
        require(amount > 0, "nothing to withdraw yet");
        token.safeTransfer(msg.sender, amount);
    }

    // ───────────────────────────── a case ─────────────────────────────

    function seatsIn(uint256 round) public pure returns (uint256) {
        return ((FIRST + 1) << round) - 1; // 3, 7, 15, 31
    }

    /// @notice The arbiterFee that terms must reserve for this jury to take the case.
    function requiredFee() external view returns (uint256) {
        return seatsIn(0) * FEE;
    }

    /// @notice Bring an escalated deal here. Anyone may do it.
    function openCase(Terms calldata t) external {
        bytes32 id = escrow.hashTerms(t);
        Case storage c = cases[id];
        require(c.phase == Phase.None, "case exists");
        require(t.arbiter == address(this) && t.token == address(token), "terms name another arbiter or token");
        require(t.arbiterFee >= seatsIn(0) * FEE, "arbiterFee too low for three seats");
        Escrow.Deal memory d = escrow.deals(id);
        require(d.state == Escrow.State.Arbitrated, "deal is not escalated");
        c.client = t.client;
        c.worker = d.worker;
        c.payer = t.payer;
        _schedule(c);
        emit CaseOpened(id, t.job);
    }

    /// @notice Seat the jurors for the current round, from the stakes as they were when it was requested.
    function draw(bytes32 id) external {
        Case storage c = cases[id];
        require(c.phase == Phase.Draw, "not waiting for a draw");
        require(block.number > c.drawBlock, "randomness not ready");
        bytes32 entropy = blockhash(c.drawBlock);
        if (entropy == 0) return _schedule(c); // older than 256 blocks: ask again
        uint256 total = _tree[SIZE].upperLookupRecent(uint32(c.snapshot));
        Round storage r = _rounds[id][c.round];
        uint256 want = total == 0 ? 0 : seatsIn(c.round);
        for (uint256 i; i < want; i++) {
            for (uint256 k; k < 8; k++) {
                uint256 ticket = uint256(keccak256(abi.encode(entropy, id, c.round, i, k))) % total;
                address who = _find(ticket, uint32(c.snapshot));
                Juror storage j = jurors[who];
                if (who == c.client || who == c.worker || who == c.payer) continue;
                if (j.locked >= j.active + j.leaving) continue; // all of its stake is already at risk
                j.locked++;
                seats[id][c.round][who]++;
                r.drawn++;
                emit Seated(id, c.round, who);
                break;
            }
        }
        c.phase = Phase.Vote;
        c.phaseStart = uint40(block.timestamp);
        emit RoundStarted(id, c.round, r.drawn);
    }

    /// @param sealed_ keccak256(abi.encode(deal, round, juror, choice, salt)), choice 1 = client's, 2 = worker's
    function commit(bytes32 id, bytes32 sealed_) external {
        Case storage c = cases[id];
        require(c.phase == Phase.Vote && block.timestamp < c.phaseStart + VOTE_TIME, "not commit time");
        require(seats[id][c.round][msg.sender] > 0, "you have no seat in this round");
        sealedVote[id][c.round][msg.sender] = sealed_;
        emit Sealed(id, c.round, msg.sender);
    }

    function reveal(bytes32 id, address juror, uint8 choice, bytes32 salt) external {
        Case storage c = cases[id];
        uint256 start = c.phaseStart + VOTE_TIME;
        require(c.phase == Phase.Vote && block.timestamp >= start && block.timestamp < start + VOTE_TIME, "not reveal time");
        require(choice == 1 || choice == 2, "choice is 1 or 2");
        require(vote[id][c.round][juror] == 0, "already revealed");
        require(sealedVote[id][c.round][juror] == keccak256(abi.encode(id, uint256(c.round), juror, choice, salt)), "does not match the sealed vote");
        vote[id][c.round][juror] = choice;
        Round storage r = _rounds[id][c.round];
        r.votes[choice] += seats[id][c.round][juror];
        r.ruling = r.votes[1] > r.votes[2] ? 1 : r.votes[2] > r.votes[1] ? 2 : 0;
        emit Voted(id, c.round, juror, choice);
    }

    /// @notice Pay for a round with 2n+1 seats. If it overturns this one, the money comes back.
    function appeal(bytes32 id) external nonReentrant {
        Case storage c = cases[id];
        uint256 start = c.phaseStart + 2 * VOTE_TIME;
        require(c.phase == Phase.Vote && block.timestamp >= start && block.timestamp < start + APPEAL_TIME, "not appeal time");
        require(c.round + 1 < ROUNDS, "no further appeal");
        c.round++;
        _rounds[id][c.round].appellant = msg.sender;
        _schedule(c);
        emit Appealed(id, c.round, msg.sender);
        token.safeTransferFrom(msg.sender, address(this), seatsIn(c.round) * FEE);
    }

    /// @notice Hand the ruling to the escrow and work out who earned what.
    function finalize(Terms calldata t) external nonReentrant {
        bytes32 id = escrow.hashTerms(t);
        Case storage c = cases[id];
        uint256 end = c.phaseStart + 2 * VOTE_TIME + (c.round + 1 < ROUNDS ? APPEAL_TIME : 0);
        require(c.phase == Phase.Vote && block.timestamp >= end, "not final yet");
        uint8 ruling = _rounds[id][c.round].ruling;
        c.phase = Phase.Done;
        c.ruling = ruling;

        // The deal may have timed out meanwhile; jurors are settled regardless. Checked up front rather
        // than with try/catch, so that nobody can suppress a ruling by starving the call of gas.
        uint256 pot;
        if (escrow.deals(id).state == Escrow.State.Arbitrated) {
            uint256 before = token.balanceOf(address(this));
            escrow.rule(t, ruling);
            pot = token.balanceOf(address(this)) - before;
        }

        uint256 coherent;
        uint256 lost;
        for (uint256 i; i <= c.round; i++) {
            Round storage r = _rounds[id][i];
            uint256 good = ruling == 0 ? r.votes[1] + r.votes[2] : r.votes[ruling];
            coherent += good;
            lost += r.drawn - good;
            if (i > 0) pot += seatsIn(i) * FEE;
        }
        pot += lost * STAKE;
        for (uint256 i = 1; i <= c.round; i++) {
            if (ruling == 0 || _rounds[id][i - 1].ruling == ruling) continue;
            uint256 back = seatsIn(i) * FEE;
            if (back > pot) back = pot;
            pot -= back;
            earned[_rounds[id][i].appellant] += back;
        }
        c.coherent = uint32(coherent);
        if (coherent > 0) {
            c.prize = pot / coherent;
        } else {
            // Nobody judged. What was paid for judging goes back to the two sides.
            earned[c.worker] += pot / 2;
            earned[c.payer] += pot / 2;
        }
        emit Decided(id, ruling, c.prize);
    }

    /// @notice Release a juror's stake from a finished case, with its prize or its loss. Anyone may call.
    function collect(bytes32 id, address juror) external {
        Case storage c = cases[id];
        require(c.phase == Phase.Done, "case not finished");
        Juror storage j = jurors[juror];
        uint32 won;
        uint32 lost;
        for (uint256 i; i <= c.round; i++) {
            uint32 n = seats[id][i][juror];
            if (n == 0) continue;
            seats[id][i][juror] = 0;
            uint8 v = vote[id][i][juror];
            if (v != 0 && (c.ruling == 0 || v == c.ruling)) won += n; else lost += n;
        }
        require(won + lost > 0, "nothing to collect");
        j.locked -= won + lost;
        earned[juror] += won * c.prize;
        uint32 fromActive = lost > j.active ? j.active : lost;
        if (fromActive > 0) {
            j.active -= fromActive;
            _add(j.leaf, -int256(uint256(fromActive)));
        }
        j.leaving -= lost - fromActive;
        emit Collected(id, juror, won, lost);
    }

    function roundOf(bytes32 id, uint256 round) external view returns (Round memory) {
        return _rounds[id][round];
    }

    function totalUnits() external view returns (uint256) {
        return _tree[SIZE].latest();
    }

    // ───────────────────────────── inside ─────────────────────────────

    function _schedule(Case storage c) internal {
        c.phase = Phase.Draw;
        c.snapshot = uint64(block.number - 1);
        c.drawBlock = uint64(block.number + DRAW_DELAY);
    }

    /// Fenwick tree over jurors, every node with its history, so a draw reads the stakes of a past block.
    function _add(uint256 leaf, int256 delta) internal {
        for (uint256 i = leaf; i <= SIZE; i += i & (~i + 1)) {
            uint224 v = _tree[i].latest();
            _tree[i].push(uint32(block.number), uint224(uint256(int256(uint256(v)) + delta)));
        }
    }

    function _find(uint256 ticket, uint32 at) internal view returns (address) {
        uint256 pos;
        for (uint256 step = SIZE >> 1; step > 0; step >>= 1) {
            uint256 v = _tree[pos + step].upperLookupRecent(at);
            if (v <= ticket) {
                ticket -= v;
                pos += step;
            }
        }
        return jurorAt[pos + 1];
    }
}
