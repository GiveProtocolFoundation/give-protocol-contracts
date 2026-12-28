// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {DonationV3} from "../contracts/DonationV3.sol";
import {CharityRegistry} from "../contracts/CharityRegistry.sol";
import {Base, FuzzSelector} from "./base/Base.sol";
import {FuzzToken} from "./mocks/Mocks.sol";
import {DonationHandler} from "./handlers/DonationHandler.sol";

/// @title GIV-1045 · DonationV3 invariant campaign (Foundry)
/// @notice Targets DonationHandler only. Properties P1..P7 are the GIV-1045 task list; MODEL is the
///         exact-outcome oracle. Each invariant checks (a) on-chain state directly against the
///         model and (b) the handler's labelled violation counter for checks done per call.
///         The strict sliding-window form of P4 lives in test-foundry/findings/ (expected to fail).
contract DonationV3Invariants is Base {
    DonationV3 internal d;
    CharityRegistry internal reg;
    DonationHandler internal h;
    FuzzToken internal t18;
    FuzzToken internal t6;
    FuzzToken internal tu;
    address internal gov;
    address[3] internal donors;
    address[2] internal treasuries;
    address[2] internal pausers;
    address[3] internal charities;

    function setUp() public virtual {
        vm.warp(1_796_000_000); // realistic chain time (Foundry starts at 1, which anchors the first 24h bucket at 0)
        gov = _actor("gov(timelock)", 0xA11CE);
        donors = [_actor("donor0", 0xD0), _actor("donor1", 0xD1), _actor("donor2-poor", 0xD2)];
        treasuries = [_actor("treasury0", 0x7E0), _actor("treasury1", 0x7E1)];
        pausers = [_actor("pauser0", 0xBA0), _actor("pauser1", 0xBA1)];
        charities = [_actor("charityActive", 0xC0), _actor("charityDeactivated", 0xC1), _actor("charityUnregistered", 0xC2)];
        address outsider = _actor("outsider", 0x0B5);

        t18 = new FuzzToken("Token18", "T18", 18);
        t6 = new FuzzToken("Token6", "T6", 6);
        tu = new FuzzToken("Unconfigured", "TU", 18);

        reg = new CharityRegistry(gov);
        vm.prank(gov);
        reg.registerCharity(charities[0]);
        vm.prank(gov);
        reg.registerCharity(charities[1]);
        vm.prank(gov);
        reg.updateCharityStatus(charities[1], false);

        uint256[3][3] memory cfg = [
            [uint256(500e18), 2500e18, 1e15], // T18  Stage-1 shape
            [uint256(500e6), 2500e6, 1e6], //    T6   USDC-like, $1 minimum
            [uint256(5 ether), 20 ether, 1e14] // native
        ];
        address[] memory toks = new address[](3);
        DonationV3.TokenConfig[] memory cfgs = new DonationV3.TokenConfig[](3);
        toks[0] = address(t18);
        toks[1] = address(t6);
        toks[2] = address(0);
        for (uint256 i = 0; i < 3; i++) cfgs[i] = DonationV3.TokenConfig(true, cfg[i][0], cfg[i][1], 0, 0, cfg[i][2]);
        d = new DonationV3(treasuries[0], gov, pausers[0], address(reg), toks, cfgs);

        for (uint256 i = 0; i < 3; i++) {
            bool poor = i == 2;
            t18.mint(donors[i], poor ? 50e18 : 1e30);
            t6.mint(donors[i], poor ? 50e6 : 1e18);
            tu.mint(donors[i], 1e30);
            vm.prank(donors[i]);
            t18.approve(address(d), type(uint256).max);
            vm.prank(donors[i]);
            t6.approve(address(d), type(uint256).max);
            vm.prank(donors[i]);
            tu.approve(address(d), type(uint256).max);
            vm.deal(donors[i], 1e24);
        }

        h = new DonationHandler(d, reg, gov, pausers, donors, treasuries, charities, outsider, [address(t18), address(t6), address(0), address(tu)], cfg);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(h);
    }

    /// @dev Repeated selectors weight the random choice towards donations.
    function targetSelectors() public view returns (FuzzSelector[] memory s) {
        bytes4[] memory sel = new bytes4[](18);
        sel[0] = DonationHandler.donateERC20.selector;
        sel[1] = DonationHandler.donateERC20.selector;
        sel[2] = DonationHandler.donateERC20.selector;
        sel[3] = DonationHandler.donateNative.selector;
        sel[4] = DonationHandler.donateNative.selector;
        sel[5] = DonationHandler.burst.selector;
        sel[6] = DonationHandler.burst.selector;
        sel[7] = DonationHandler.warp.selector;
        sel[8] = DonationHandler.warpEdge.selector;
        sel[9] = DonationHandler.setPause.selector;
        sel[10] = DonationHandler.setTokenConfig.selector;
        sel[11] = DonationHandler.setFee.selector;
        sel[12] = DonationHandler.setTreasury.selector;
        sel[13] = DonationHandler.regOp.selector;
        sel[14] = DonationHandler.nonOwnerAdmin.selector;
        sel[15] = DonationHandler.ownerRepointRegistry.selector;
        sel[16] = DonationHandler.setPauser.selector;
        sel[17] = DonationHandler.ownerRenounce.selector;
        s = new FuzzSelector[](1);
        s[0] = FuzzSelector(address(h), sel);
    }

    function _noViolations(string memory label) internal view {
        require(h.count(label) == 0, h.firstViolation());
    }

    // ---------------------------------------------------------------- P1
    function invariant_P1_conservation_and_zero_residual() public view {
        require(t18.balanceOf(address(d)) == 0 && t6.balanceOf(address(d)) == 0 && tu.balanceOf(address(d)) == 0, "P1: DonationV3 holds ERC20");
        require(address(d).balance == 0, "P1: DonationV3 holds native");
        for (uint256 i = 0; i < 3; i++) require(d.totalReceived(charities[i]) == h.mTotalReceived(charities[i]), "P1: totalReceived drift");
        _noViolations("P1");
    }

    // ---------------------------------------------------------------- P2
    function invariant_P2_fee_rate() public view {
        uint256 r = d.platformFeeRate();
        require(r <= d.MAX_FEE_RATE(), "P2: fee above MAX_FEE_RATE");
        if (!h.mFeeChanged()) require(r == 50, "P2: fee != 50 bps without an owner update");
        require(r == h.mFee(), "P2: fee differs from model");
        _noViolations("P2");
    }

    // ---------------------------------------------------------------- P3
    function invariant_P3_deny_by_default() public view {
        (bool en, , , , , ) = d.tokenConfigs(address(tu));
        (bool enM, , , , , ) = h.m(3);
        require(en == enM, "P3: TU allowlist state drift");
        _noViolations("P3");
    }

    // ---------------------------------------------------------------- P4 (documented bucket form)
    function invariant_P4_caps_and_minimum() public view {
        address[4] memory ta = [address(t18), address(t6), address(0), address(tu)];
        for (uint256 i = 0; i < 4; i++) {
            (bool en, uint256 perTx, uint256 daily, uint256 start, uint256 vol, uint256 min) = d.tokenConfigs(ta[i]);
            (bool enM, uint256 perTxM, uint256 dailyM, uint256 minM, uint256 startM, uint256 volM) = h.m(i);
            require(en == enM && perTx == perTxM && daily == dailyM && min == minM, "P4: token config drift");
            require(start == startM && vol == volM, "P4: window state drift");
            // The owner may lower dailyCap below the volume already used in the open window; no
            // further donation can settle then. The handler checks vol <= daily on every success.
            if (en) require(perTx > 0 && daily >= perTx && min > 0, "P4: invalid enabled config");
        }
        _noViolations("P4");
    }

    // ---------------------------------------------------------------- P5
    function invariant_P5_registered_active_charity_only() public view {
        address[4] memory cs = [charities[0], charities[1], charities[2], address(0)];
        for (uint256 i = 0; i < 4; i++) {
            (bool r, address w, bool a) = reg.getCharityInfo(cs[i]);
            require(r == h.mReg(cs[i]), "P5: registration drift");
            require(a == (h.mReg(cs[i]) && h.mActive(cs[i])), "P5: active drift");
            if (a) require(r, "P5: active but unregistered");
            if (r) require(w == cs[i], "P5: payout wallet != registered identity");
        }
        _noViolations("P5");
    }

    // ---------------------------------------------------------------- P6
    function invariant_P6_pause_and_owner_only() public view {
        require(d.owner() == gov && reg.owner() == gov, "P6: owner changed");
        require(d.paused() == h.mPaused(), "P6: paused drift");
        require(d.pauser() == h.mPauser(), "P6: pauser drift");
        require(d.giveProtocolTreasury() == h.mTreasury(), "P6: treasury drift");
        require(address(d.charityRegistry()) == address(reg), "P6: registry re-pointed");
        _noViolations("P6");
    }

    // ---------------------------------------------------------------- P7
    function invariant_P7_causeId() public view {
        _noViolations("P7");
    }

    // ---------------------------------------------------------------- exact-outcome oracle
    function invariant_MODEL_exact_outcomes() public view {
        _noViolations("MODEL");
    }

    function invariant_all_labels_clean() public view {
        require(h.violations() == 0, h.firstViolation());
    }

    /// @dev Reachability evidence per run (printed with -vv): proves the campaign reaches
    ///      successful donations on every asset, window resets and daily-cap reverts.
    function afterInvariant() public view {
        _log("successes T18", h.successes(0));
        _log("successes T6", h.successes(1));
        _log("successes native", h.successes(2));
        _log("successes TU (after owner enabled it)", h.successes(3));
        _log("reverts (all predicted)", h.reverts());
        _log("window resets", h.windowResets());
        _log("ExceedsDailyCap reverts", h.dailyCapHits());
        _log("causeId != 0 events", h.causeNonZero());
        _log("bytes32(0) overload events", h.causeZeroOverload());
        _log("strict sliding-window overruns (F1/F2, measured only)", h.slidingViolations());
    }

    function _log(string memory k, uint256 v) internal view {
        (bool ok, ) = address(0x000000000000000000636F6e736F6c652e6c6f67).staticcall(abi.encodeWithSignature("log(string,uint256)", k, v));
        ok;
    }
}
