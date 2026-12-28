// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {DonationV3} from "../../contracts/DonationV3.sol";
import {CharityRegistry} from "../../contracts/CharityRegistry.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Base, Vm} from "../base/Base.sol";
import {FuzzToken} from "../mocks/Mocks.sol";

/// @title DonationHandler (GIV-1045)
/// @notice Bounded handler for the DonationV3 invariant campaign. Every call is first predicted by
///         a reference model of DonationV3/CharityRegistry (docs/V2_AUDIT_SCOPE.md §3): exact
///         success, or the exact revert bytes. The call is then made from the right actor; any
///         mismatch is recorded as a labelled violation (P1..P7, MODEL) that the invariant_*
///         functions assert to be zero. The handler itself never reverts.
contract DonationHandler is Base {
    uint256 internal constant DAY = 24 hours;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant MAXFEE = 500;
    uint256 internal constant MAXU = type(uint256).max;

    DonationV3 public immutable d;
    CharityRegistry public immutable reg;
    address public immutable gov; // stands in for the 72h TimelockController (owner of both)
    address[2] public pausers; // pausers[0] at deploy
    address[3] public donors; // donors[2] is under-funded
    address[2] public treasuries;
    address[3] public charities; // 0 active, 1 deactivated, 2 never registered
    address public outsider;
    address[4] public tokAddr; // 0 T18, 1 T6, 2 native (address(0)), 3 TU (never configured)

    struct TM {
        bool enabled;
        uint256 perTx;
        uint256 daily;
        uint256 min;
        uint256 start;
        uint256 vol;
    }

    // ---------------- reference model
    TM[4] public m;
    uint256 public mFee = 50;
    bool public mFeeChanged;
    bool public mPaused;
    address public mTreasury;
    address public mPauser;
    mapping(address => bool) public mReg;
    mapping(address => bool) public mActive;
    mapping(address => uint256) public mTotalReceived;

    // ---------------- ghosts
    mapping(bytes32 => uint256) public violationsOf; // keccak(label) => count
    uint256 public violations;
    string public firstViolation;
    uint256[4] public successes;
    uint256 public reverts;
    uint256 public windowResets;
    uint256 public dailyCapHits;
    uint256 public causeNonZero;
    uint256 public causeZeroOverload;
    struct E {
        uint256 t;
        uint256 amt;
    }
    mapping(uint256 => E[]) internal logs;
    uint256 public slidingChecks;
    uint256 public slidingViolations; // strict "any 24h sliding window" measurement (finding F1/F2)

    constructor(
        DonationV3 _d,
        CharityRegistry _reg,
        address _gov,
        address[2] memory _pausers,
        address[3] memory _donors,
        address[2] memory _treasuries,
        address[3] memory _charities,
        address _outsider,
        address[4] memory _tok,
        uint256[3][3] memory cfg // perTx, daily, min for T18, T6, native
    ) {
        d = _d;
        reg = _reg;
        gov = _gov;
        pausers = _pausers;
        mPauser = _pausers[0];
        donors = _donors;
        treasuries = _treasuries;
        charities = _charities;
        outsider = _outsider;
        tokAddr = _tok;
        for (uint256 i = 0; i < 3; i++) m[i] = TM(true, cfg[i][0], cfg[i][1], cfg[i][2], 0, 0);
        mTreasury = _treasuries[0];
        mReg[_charities[0]] = true;
        mActive[_charities[0]] = true;
        mReg[_charities[1]] = true;
    }

    // =========================================================================== helpers

    function _violate(string memory label, string memory what) internal {
        violations++;
        violationsOf[keccak256(bytes(label))]++;
        if (bytes(firstViolation).length == 0) firstViolation = string.concat("[", label, "] ", what);
    }

    function count(string calldata label) external view returns (uint256) {
        return violationsOf[keccak256(bytes(label))];
    }

    function _caller(uint256 s) internal view returns (address) {
        uint256 k = s % 9;
        if (k < 5) return gov;
        if (k == 5) return donors[0];
        if (k == 6) return outsider;
        if (k == 7) return charities[0];
        return treasuries[0];
    }

    function _charity(uint256 s, bool bias) internal view returns (address) {
        if (bias) return charities[0];
        uint256 k = s % 4;
        return k == 3 ? address(0) : charities[k];
    }

    function _balance(uint256 ti, address who) internal view returns (uint256) {
        return ti == 2 ? who.balance : IERC20(tokAddr[ti]).balanceOf(who);
    }

    function _scale(uint256 ti) internal pure returns (uint256) {
        return ti == 1 ? 1e6 : 1e18;
    }

    function _amount(uint256 mode, uint256 frac, uint256 ti) internal view returns (uint256) {
        TM storage c = m[ti];
        uint256 perTx = c.perTx > 0 ? c.perTx : 500 * _scale(ti);
        uint256 vol = block.timestamp >= c.start + DAY ? 0 : c.vol;
        uint256 remain = c.daily > vol ? c.daily - vol : 0;
        uint256 rem = remain < perTx ? remain : perTx;
        mode = mode % 15;
        if (mode == 0) return 0;
        if (mode == 1) return 1;
        if (mode == 2) return c.min > 0 ? c.min - 1 : 0;
        if (mode == 3) return c.min;
        if (mode <= 6) return c.min + ((perTx > c.min ? perTx - c.min : 0) * frac) / 1e6;
        if (mode <= 8) return perTx;
        if (mode == 9) return perTx + 1;
        if (mode <= 11) return rem;
        if (mode == 12) return rem + 1;
        if (mode == 13) return (2 * perTx * frac) / 1e6;
        return MAXU;
    }

    /// @dev Mirrors DonationV3._checkTokenCaps. Returns empty `err` on success.
    function _predictCaps(uint256 ti, uint256 amount) internal view returns (bytes memory err, uint256 start, uint256 vol) {
        TM storage c = m[ti];
        address token = tokAddr[ti];
        if (!c.enabled) return (abi.encodeWithSelector(DonationV3.TokenNotAllowed.selector, token), 0, 0);
        if (c.min == 0) return (abi.encodeWithSelector(DonationV3.InvalidAmount.selector, 0, "Token minimum not configured"), 0, 0);
        if (amount < c.min) return (abi.encodeWithSelector(DonationV3.InvalidAmount.selector, amount, "Donation amount too small"), 0, 0);
        if (amount > c.perTx) return (abi.encodeWithSelector(DonationV3.ExceedsPerTxCap.selector, token, amount, c.perTx), 0, 0);
        start = c.start;
        vol = c.vol;
        if (block.timestamp >= start + DAY) {
            start = block.timestamp;
            vol = 0;
        }
        if (vol + amount > c.daily) return (abi.encodeWithSelector(DonationV3.ExceedsDailyCap.selector, token, amount, vol, c.daily), 0, 0);
        return ("", start, vol + amount);
    }

    function _charityErr(address ch) internal view returns (bytes memory) {
        if (!mReg[ch]) return abi.encodeWithSelector(DonationV3.CharityNotRegistered.selector, ch);
        if (!mActive[ch]) return abi.encodeWithSelector(DonationV3.CharityNotActive.selector, ch);
        return "";
    }

    function _paused() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Pausable.EnforcedPause.selector);
    }

    function _ownable(address who) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who);
    }

    // =========================================================================== donations

    struct ErcIn {
        uint8 actor;
        uint8 tok;
        uint8 ch;
        uint8 bias; // < 3 → active charity
        uint8 mode;
        uint32 frac;
        uint8 tipMode;
        uint32 tipFrac;
        uint8 variant;
        bytes32 cause;
        uint256 pct;
        uint8 opt;
    }

    struct X {
        address donor;
        uint256 ti;
        address token;
        address charity;
        uint256 variant;
        uint256 amount;
        uint256 tip;
        bytes32 cause;
        uint256 pct;
        uint8 opt;
        uint256 bal;
        uint256 fee;
        uint256 net;
        uint256 toT;
        uint256 total;
        uint256 newStart;
        uint256 newVol;
        bytes exp;
        uint256 value; // native only
    }

    function donateERC20(ErcIn calldata a) external {
        _erc(a);
    }

    function _erc(ErcIn memory a) internal {
        X memory x;
        x.donor = donors[a.actor % 3];
        uint8[5] memory pick = [0, 0, 1, 1, 3];
        x.ti = pick[a.tok % 5];
        x.token = tokAddr[x.ti];
        x.charity = _charity(a.ch, a.bias % 5 < 3);
        x.variant = a.variant % 6;
        x.amount = _amount(a.mode, a.frac % 1_000_001, x.ti);
        x.bal = IERC20(x.token).balanceOf(x.donor);
        x.cause = x.variant % 2 == 0 ? a.cause : bytes32(0);
        uint256[7] memory pcts = [uint256(0), 500, 1000, 2000, 10_000, 1 << 255, a.pct % 50_001];
        x.pct = pcts[a.pct % 7];
        x.opt = a.opt % 5;
        if (x.variant <= 1) {
            uint256 tm = a.tipMode % 8;
            uint256 tf = a.tipFrac % 1_000_001;
            if (tm <= 1) x.tip = 0;
            else if (tm <= 3) x.tip = x.amount < MAXU / 1e6 ? (x.amount * tf) / 1e7 : 1;
            else if (tm == 4) x.tip = x.amount;
            else if (tm == 5) x.tip = (tf + 1) * 1e20;
            else if (tm == 6) x.tip = MAXU - tf;
            else x.tip = x.bal + 1;
        }
        _predictErc(x);

        uint256 cB = _balance(x.ti, x.charity);
        uint256 tB = _balance(x.ti, mTreasury);
        uint256 dB = x.bal;
        vm.recordLogs();
        vm.prank(x.donor);
        (bool ok, bytes memory ret) = address(d).call(_ercCalldata(x));
        _settle(x, ok, ret, cB, tB, dB);
    }

    function _ercCalldata(X memory x) internal pure returns (bytes memory) {
        if (x.variant == 0) return abi.encodeWithSignature("processDonation(address,address,uint256,uint256,bytes32)", x.charity, x.token, x.amount, x.tip, x.cause);
        if (x.variant == 1) return abi.encodeWithSignature("processDonation(address,address,uint256,uint256)", x.charity, x.token, x.amount, x.tip);
        if (x.variant == 2) return abi.encodeWithSignature("processDonationWithPercentageTip(address,address,uint256,uint256,bytes32)", x.charity, x.token, x.amount, x.pct, x.cause);
        if (x.variant == 3) return abi.encodeWithSignature("processDonationWithPercentageTip(address,address,uint256,uint256)", x.charity, x.token, x.amount, x.pct);
        if (x.variant == 4) return abi.encodeWithSignature("processDonationWithSuggestedTip(address,address,uint256,uint8,bytes32)", x.charity, x.token, x.amount, x.opt, x.cause);
        return abi.encodeWithSignature("processDonationWithSuggestedTip(address,address,uint256,uint8)", x.charity, x.token, x.amount, x.opt);
    }

    function _predictErc(X memory x) internal view {
        if (mPaused) return _set(x, _paused());
        if (x.variant == 2 || x.variant == 3) {
            if (x.amount != 0 && x.pct > MAXU / x.amount) return _set(x, _panic(0x11));
            x.tip = (x.amount * x.pct) / BPS;
        }
        if (x.variant == 4 || x.variant == 5) {
            if (x.opt >= 3) return _set(x, abi.encodeWithSelector(DonationV3.InvalidTipOption.selector, x.opt));
            uint256[3] memory rates = [uint256(500), 1000, 2000];
            uint256 r = rates[x.opt];
            if (x.amount != 0 && r > MAXU / x.amount) return _set(x, _panic(0x11));
            x.tip = (x.amount * r) / BPS;
        }
        bytes memory ce = _charityErr(x.charity);
        if (ce.length > 0) return _set(x, ce);
        bytes memory capErr;
        (capErr, x.newStart, x.newVol) = _predictCaps(x.ti, x.amount);
        if (capErr.length > 0) return _set(x, capErr);
        if (x.amount != 0 && mFee > MAXU / x.amount) return _set(x, _panic(0x11));
        x.fee = (x.amount * mFee) / BPS;
        x.net = x.amount - x.fee;
        if (x.tip > MAXU - x.fee) return _set(x, _panic(0x11));
        if (x.tip > MAXU - x.amount) return _set(x, _panic(0x11));
        x.toT = x.fee + x.tip;
        x.total = x.amount + x.tip;
        if (x.bal < x.net) return _set(x, abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, x.donor, x.bal, x.net));
        if (x.toT > 0 && x.bal - x.net < x.toT)
            return _set(x, abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, x.donor, x.bal - x.net, x.toT));
    }

    function _set(X memory x, bytes memory err) internal pure {
        x.exp = err;
    }

    struct NatIn {
        uint8 actor;
        uint8 ch;
        uint8 bias;
        uint8 mode;
        uint32 frac;
        uint8 tipMode;
        uint32 tipFrac;
        bool withCause;
        bytes32 cause;
    }

    function donateNative(NatIn calldata a) external {
        _nat(a);
    }

    function _nat(NatIn memory a) internal {
        X memory x;
        x.donor = donors[a.actor % 3];
        x.ti = 2;
        x.token = address(0);
        x.charity = _charity(a.ch, a.bias % 5 < 3);
        x.amount = _amount(a.mode, a.frac % 1_000_001, 2);
        if (x.amount > 100 ether) x.amount = 100 ether;
        uint256 tm = a.tipMode % 5;
        if (tm <= 1) x.tip = 0;
        else if (tm == 2) x.tip = (x.amount * (a.tipFrac % 1_000_001)) / 1e7;
        else if (tm == 3) x.tip = x.amount;
        else x.tip = x.amount + 1;
        x.value = tm >= 3 ? x.amount : x.amount + x.tip;
        x.cause = a.withCause ? a.cause : bytes32(0);
        x.variant = a.withCause ? 0 : 1;

        // predict
        if (mPaused) x.exp = _paused();
        if (x.exp.length == 0) x.exp = _charityErr(x.charity);
        if (x.exp.length == 0 && x.tip > x.value) x.exp = abi.encodeWithSelector(DonationV3.InvalidAmount.selector, x.tip, "Tip exceeds msg.value");
        uint256 ca = x.tip > x.value ? 0 : x.value - x.tip;
        if (x.exp.length == 0) {
            (x.exp, x.newStart, x.newVol) = _predictCaps(2, ca);
        }
        if (x.exp.length == 0) {
            x.fee = (ca * mFee) / BPS;
            x.net = ca - x.fee;
            x.toT = x.fee + x.tip;
            x.total = x.value;
        }
        x.amount = ca;

        vm.deal(x.donor, x.donor.balance + x.value);
        uint256 cB = x.charity.balance;
        uint256 tB = mTreasury.balance;
        uint256 dB = x.donor.balance;
        bytes memory cd = a.withCause
            ? abi.encodeWithSignature("donateNative(address,uint256,bytes32)", x.charity, x.tip, x.cause)
            : abi.encodeWithSignature("donateNative(address,uint256)", x.charity, x.tip);
        vm.recordLogs();
        vm.prank(x.donor);
        (bool ok, bytes memory ret) = address(d).call{value: x.value}(cd);
        _settle(x, ok, ret, cB, tB, dB);
    }

    /// @dev Burst: n back-to-back near-cap donations so sequences reach the daily cap and edges.
    function burst(uint8 tokS, uint8 n, uint8 modeS, uint8 actor, bytes32 cause) external {
        uint256 k = 2 + (n % 6);
        uint8[3] memory modes = [7, 10, 5];
        for (uint256 i = 0; i < k; i++) {
            if (tokS % 3 == 2) {
                _nat(NatIn(actor % 2, 0, 0, modes[modeS % 3], uint32(i * 7919), 2, 1000, true, cause));
            } else {
                _erc(ErcIn(actor % 2, tokS % 3 == 0 ? 0 : 2, 0, 0, modes[modeS % 3], uint32(i * 7919), 2, 1000, uint8(i % 6), cause, 1, uint8(i % 3)));
            }
        }
    }

    function _settle(X memory x, bool ok, bytes memory ret, uint256 cB, uint256 tB, uint256 dB) internal {
        bool predOk = x.exp.length == 0;
        if (!ok) reverts++;
        if (!ok && !predOk) {
            if (!_eq(ret, x.exp)) _violate("MODEL", "revert data differs from model");
            if (ret.length >= 4 && bytes4(ret) == DonationV3.ExceedsDailyCap.selector) dailyCapHits++;
            return;
        }
        if (ok && !predOk) {
            if (mPaused) return _violate("P6", "donation succeeded while paused");
            if (_charityErr(x.charity).length > 0) return _violate("P5", "donation to unregistered/inactive charity succeeded");
            if (!m[x.ti].enabled) return _violate("P3", "donation with disabled/unconfigured token succeeded");
            if (x.amount < m[x.ti].min || x.amount > m[x.ti].perTx) return _violate("P4", "per-tx cap or gross minimum bypassed");
            if (bytes4(x.exp) == DonationV3.ExceedsDailyCap.selector) return _violate("P4", "daily cap bypassed");
            return _violate("MODEL", "expected revert but call succeeded");
        }
        if (!ok && predOk) return _violate("MODEL", "expected success but call reverted");

        // ---------- success: P1 conservation on observed balances
        uint256 dC = _balance(x.ti, x.charity) - cB;
        uint256 dT = _balance(x.ti, mTreasury) - tB;
        uint256 paid = dB - _balance(x.ti, x.donor);
        uint256 gross = x.ti == 2 ? x.value : x.total;
        if (dC != x.net) _violate("P1", "charity did not receive netToCharity");
        if (dT != x.toT) _violate("P1", "treasury did not receive mandatoryFee + platformTip");
        if (dC + dT != gross) _violate("P1", "netToCharity + totalToTreasury != gross");
        if (paid != gross) _violate("P1", "donor paid != gross");
        if (_balance(x.ti, address(d)) != 0) _violate("P1", "DonationV3 retains a balance of the donated asset");
        if (mFee == 50 && x.net != x.amount - (x.amount * 50) / BPS) _violate("P2", "fee is not 50 bps");
        _checkEvent(x);
        _apply(x);
    }

    function _checkEvent(X memory x) internal {
        Vm.Log[] memory logs_ = vm.getRecordedLogs();
        bool found;
        for (uint256 i = 0; i < logs_.length; i++) {
            Vm.Log memory l = logs_[i];
            if (l.emitter != address(d) || l.topics.length != 4 || l.topics[0] != DonationV3.DonationProcessed.selector) continue;
            found = true;
            if (l.topics[3] != x.cause) _violate("P7", "DonationProcessed.causeId differs from input");
            if (address(uint160(uint256(l.topics[2]))) != x.charity || address(uint160(uint256(l.topics[1]))) != x.donor)
                _violate("P5", "event routing differs");
            (address token, uint256 net, uint256 toT, uint256 total, , bytes32 id) = abi.decode(l.data, (address, uint256, uint256, uint256, uint256, bytes32));
            if (token != x.token || net != x.net || toT != x.toT || total != (x.ti == 2 ? x.value : x.total)) _violate("P1", "event amounts differ");
            (, address pb, uint256 ca, uint256 gpa, , , , , bytes32 rc) = d.taxReceipts(id);
            if (rc != x.cause) _violate("P7", "tax receipt causeId differs");
            if (pb != x.charity || ca != x.net || gpa != x.toT) _violate("P1", "tax receipt amounts differ");
        }
        if (!found) _violate("P7", "no DonationProcessed event");
        if (x.cause != bytes32(0)) causeNonZero++;
        else if (x.variant % 2 == 1) causeZeroOverload++;
    }

    function _apply(X memory x) internal {
        TM storage c = m[x.ti];
        if (x.newStart != c.start) windowResets++;
        c.start = x.newStart;
        c.vol = x.newVol;
        mTotalReceived[x.charity] += x.net;
        successes[x.ti]++;
        if (x.amount > c.perTx || x.amount < c.min || c.vol > c.daily) _violate("P4", "bucket cap restatement failed");
        // strict sliding-window measurement (F1/F2) — not a P4 failure, see findings profile
        logs[x.ti].push(E(block.timestamp, x.amount));
        E[] storage L = logs[x.ti];
        uint256 s;
        for (uint256 i = L.length; i > 0; i--) {
            if (L[i - 1].t + DAY <= block.timestamp) break;
            s += L[i - 1].amt;
        }
        slidingChecks++;
        if (s > c.daily) slidingViolations++;
    }

    // =========================================================================== time

    function warp(uint256 s) external {
        uint256[8] memory picks = [uint256(1), 60, 3600, 43_200, DAY - 1, DAY, DAY + 1, 2 * DAY];
        uint256 dt = s % 2 == 0 ? picks[(s >> 1) % 8] : 1 + ((s >> 1) % (3 * DAY));
        vm.warp(block.timestamp + dt);
    }

    function warpEdge(uint8 tokS, uint8 offS) external {
        TM storage c = m[tokS % 3];
        uint256 target = c.start + DAY + (offS % 7) - 3;
        if (c.start != 0 && target > block.timestamp) vm.warp(target);
    }

    // =========================================================================== admin

    function _expect(string memory what, bool ok, bytes memory ret, bytes memory exp, address caller, string memory onlyOwnerLabel) internal returns (bool applied) {
        bool predOk = exp.length == 0;
        if (!ok) reverts++;
        if (ok && !predOk) {
            if (caller != gov) _violate("P6", string.concat("non-owner ", what, " succeeded"));
            else _violate(onlyOwnerLabel, string.concat(what, " succeeded but model expected revert"));
            return false;
        }
        if (!ok && predOk) {
            _violate("MODEL", string.concat(what, " reverted but model expected success"));
            return false;
        }
        if (!ok && !_eq(ret, exp)) _violate("MODEL", string.concat(what, " revert data differs"));
        return ok;
    }

    function setPause(uint8 callerS, bool p) external {
        // Mostly the current pauser; sometimes a replaced or future pauser, the owner or an outsider.
        uint256 k = callerS % 9;
        address c = k < 5 ? mPauser : k == 5 ? pausers[0] : k == 6 ? pausers[1] : k == 7 ? gov : outsider;
        bytes memory exp;
        if (c != mPauser) exp = abi.encodeWithSelector(DonationV3.NotPauser.selector, c);
        else if (p && mPaused) exp = _paused();
        else if (!p && !mPaused) exp = abi.encodeWithSelector(Pausable.ExpectedPause.selector);
        vm.prank(c);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeWithSignature(p ? "pause()" : "unpause()"));
        if (_expect(p ? "pause" : "unpause", ok, ret, exp, c, "P6")) mPaused = p;
    }

    struct CfgIn {
        uint8 caller;
        uint8 tok;
        uint8 tok2;
        uint8 form;
        uint8 enabledS;
        uint16 perTxUnits;
        uint8 dailyRel;
        uint8 minRel;
    }

    function _buildCfg(CfgIn memory a, uint256 ti) internal pure returns (DonationV3.TokenConfig memory c) {
        uint256 scale = _scale(ti);
        uint256 perTx = uint256(a.perTxUnits % 1001) * scale;
        uint256 r = a.dailyRel % 5;
        c.enabled = a.enabledS % 5 != 0;
        c.perTxCap = perTx;
        c.dailyCap = r == 0 ? (perTx > 0 ? perTx - 1 : 0) : r == 1 ? perTx : r == 2 ? perTx * 2 : r == 3 ? perTx * 5 : perTx * 10;
        uint256 mr = a.minRel % 5;
        c.minDonation = mr == 0 ? 0 : mr == 1 ? 1 : mr == 2 ? scale : mr == 3 ? perTx : perTx + 1;
    }

    function _cfgErr(DonationV3.TokenConfig memory c) internal pure returns (bytes memory) {
        if (!c.enabled) return "";
        if (c.perTxCap == 0) return abi.encodeWithSelector(DonationV3.InvalidAmount.selector, 0, "Per-tx cap must be > 0");
        if (c.dailyCap < c.perTxCap) return abi.encodeWithSelector(DonationV3.InvalidAmount.selector, c.dailyCap, "Daily cap must be >= per-tx cap");
        if (c.minDonation == 0) return abi.encodeWithSelector(DonationV3.InvalidAmount.selector, 0, "Minimum donation must be > 0");
        return "";
    }

    function setTokenConfig(CfgIn calldata a) external {
        address c = _caller(a.caller);
        uint256 form = a.form % 5; // 0,1 single · 2 batch of 1 · 3 batch of 2 · 4 length mismatch
        uint256 n = form >= 3 ? 2 : 1;
        uint256[] memory tis = new uint256[](n);
        tis[0] = a.tok % 4;
        if (n == 2) tis[1] = a.tok2 % 4;
        address[] memory toks = new address[](n);
        DonationV3.TokenConfig[] memory cfgs = new DonationV3.TokenConfig[](n);
        bytes memory exp;
        for (uint256 i = 0; i < n; i++) {
            toks[i] = tokAddr[tis[i]];
            cfgs[i] = _buildCfg(a, tis[i]);
            if (exp.length == 0) exp = _cfgErr(cfgs[i]);
        }
        if (form == 4) exp = abi.encodeWithSelector(DonationV3.InvalidAmount.selector, 2, "Token/config length mismatch");
        if (c != gov) exp = _ownable(c);
        bytes memory cd;
        if (form <= 1) cd = abi.encodeCall(DonationV3.setTokenConfig, (toks[0], cfgs[0].enabled, cfgs[0].perTxCap, cfgs[0].dailyCap, cfgs[0].minDonation));
        else if (form == 4) {
            DonationV3.TokenConfig[] memory one = new DonationV3.TokenConfig[](1);
            one[0] = cfgs[0];
            cd = abi.encodeCall(DonationV3.setTokenConfigs, (toks, one));
        } else cd = abi.encodeCall(DonationV3.setTokenConfigs, (toks, cfgs));
        vm.prank(c);
        (bool ok, bytes memory ret) = address(d).call(cd);
        if (_expect("setTokenConfig", ok, ret, exp, c, "P4")) {
            for (uint256 i = 0; i < n; i++) {
                m[tis[i]] = TM(cfgs[i].enabled, cfgs[i].perTxCap, cfgs[i].dailyCap, cfgs[i].minDonation, m[tis[i]].start, m[tis[i]].vol);
            }
        }
    }

    function setFee(uint8 callerS, uint256 rateS) external {
        address c = _caller(callerS);
        uint256[14] memory picks = [uint256(0), 1, 49, 50, 51, 100, 499, 500, 501, 1000, 10_000, MAXU, rateS % 1001, rateS];
        uint256 rate = picks[rateS % 14];
        bytes memory exp;
        if (c != gov) exp = _ownable(c);
        else if (rate > MAXFEE) exp = abi.encodeWithSelector(DonationV3.InvalidFeeRate.selector, rate);
        vm.prank(c);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeCall(DonationV3.updatePlatformFeeRate, (rate)));
        if (_expect("updatePlatformFeeRate", ok, ret, exp, c, "P2")) {
            mFee = rate;
            mFeeChanged = true;
        }
    }

    function setTreasury(uint8 callerS, uint8 toS) external {
        address c = _caller(callerS);
        address to = toS % 3 == 2 ? address(0) : treasuries[toS % 3];
        bytes memory exp;
        if (c != gov) exp = _ownable(c);
        else if (to == address(0)) exp = _error("Invalid treasury address");
        vm.prank(c);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeCall(DonationV3.updateTreasury, (to)));
        if (_expect("updateTreasury", ok, ret, exp, c, "MODEL")) mTreasury = to;
    }

    function setPauser(uint8 callerS, uint8 toS) external {
        address c = _caller(callerS);
        address to = toS % 3 == 2 ? address(0) : pausers[toS % 3];
        bytes memory exp;
        if (c != gov) exp = _ownable(c);
        else if (to == address(0)) exp = _error("Invalid pauser address");
        vm.prank(c);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeCall(DonationV3.setPauser, (to)));
        if (_expect("setPauser", ok, ret, exp, c, "P6")) mPauser = to;
    }

    /// @dev Owner tries to renounce ownership (must always fail on both contracts).
    function ownerRenounce(bool registry) external {
        bytes memory exp = abi.encodeWithSelector(DonationV3.RenounceDisabled.selector);
        vm.prank(gov);
        (bool ok, bytes memory ret) = (registry ? address(reg) : address(d)).call(abi.encodeCall(Ownable.renounceOwnership, ()));
        _expect("renounceOwnership", ok, ret, exp, gov, "P6");
    }

    function regOp(uint8 callerS, uint8 op, uint8 chS, uint8 ch2S, bool status) external {
        address c = _caller(callerS);
        address c1 = _charity(chS, false);
        address c2 = _charity(ch2S, false);
        bytes memory exp;
        bytes memory cd;
        uint256 o = op % 4;
        if (o == 0) {
            if (c1 == address(0)) exp = _error("Invalid charity address");
            else if (mReg[c1]) exp = _error("Charity already registered");
            cd = abi.encodeCall(CharityRegistry.registerCharity, (c1));
        } else if (o == 1) {
            address[] memory list = new address[](2);
            list[0] = c1;
            list[1] = c2;
            cd = abi.encodeCall(CharityRegistry.registerCharities, (list));
        } else {
            if (!mReg[c1]) exp = abi.encodeWithSelector(CharityRegistry.CharityNotRegistered.selector, c1);
            cd = abi.encodeCall(CharityRegistry.updateCharityStatus, (c1, status));
        }
        if (c != gov) exp = _ownable(c);
        vm.prank(c);
        (bool ok, bytes memory ret) = address(reg).call(cd);
        if (_expect("registry op", ok, ret, exp, c, "P5")) {
            if (o == 0) {
                mReg[c1] = true;
                mActive[c1] = true;
            } else if (o == 1) {
                if (c1 != address(0) && !mReg[c1]) (mReg[c1], mActive[c1]) = (true, true);
                if (c2 != address(0) && !mReg[c2]) (mReg[c2], mActive[c2]) = (true, true);
            } else mActive[c1] = status;
        }
    }

    /// @dev Ownership changes and registry re-pointing attempted by non-owners (owner-side
    ///      ownership changes are excluded here; see Governance.t.sol).
    function nonOwnerAdmin(uint8 callerS, uint8 op, bool zero) external {
        address c = _caller(callerS);
        if (c == gov) c = donors[0];
        address target = zero ? address(0) : outsider;
        uint256 o = op % 6;
        bytes memory cd;
        address where = address(d);
        if (o == 0) cd = abi.encodeCall(Ownable.transferOwnership, (target));
        else if (o == 1) cd = abi.encodeCall(Ownable.renounceOwnership, ());
        else if (o == 2) cd = abi.encodeCall(DonationV3.setCharityRegistry, (target));
        else if (o == 3) (cd, where) = (abi.encodeCall(Ownable.transferOwnership, (target)), address(reg));
        else if (o == 4) (cd, where) = (abi.encodeCall(Ownable.renounceOwnership, ()), address(reg));
        else cd = abi.encodeCall(DonationV3.updatePlatformFeeRate, (50));
        vm.prank(c);
        (bool ok, bytes memory ret) = where.call(cd);
        _expect("non-owner admin", ok, ret, _ownable(c), c, "P6");
    }

    /// @dev Owner tries to re-point the registry (must always fail: set-once).
    function ownerRepointRegistry(bool zero) external {
        address target = zero ? address(0) : outsider;
        bytes memory exp = zero ? _error("Invalid registry address") : _error("Registry already set");
        vm.prank(gov);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeCall(DonationV3.setCharityRegistry, (target)));
        _expect("setCharityRegistry", ok, ret, exp, gov, "P6");
    }
}
