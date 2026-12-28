// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

// ============================================================================================
//  GIV-1045 · ACCEPTED FINDING F1. THESE TESTS ARE EXPECTED TO FAIL.
//  Run: npm run test:fuzz:findings   (FOUNDRY_PROFILE=findings; excluded from every other run)
//
//  They assert the strict form of task property 4: "the cumulative principal in ANY rolling 24h
//  window never exceeds dailyCap". The owner accepted the fixed-window behaviour on 2026-12-28,
//  and the NatSpec and docs/V2_AUDIT_SCOPE.md describe it. F2 is fixed; its regression test is
//  test_F2_* in DonationV3.adversarial.t.sol.
//  See docs/audit-prep/V2_FUZZ_REPORT.md §Findings.
// ============================================================================================

import {DonationV3} from "../../contracts/DonationV3.sol";
import {DonationV3Invariants} from "../DonationV3.invariants.t.sol";

contract DailyCapFindings is DonationV3Invariants {
    uint256 internal constant PER_TX = 500e18;
    uint256 internal constant DAILY = 2500e18;

    function _donate(uint256 ts, uint256 amount) internal {
        vm.warp(ts);
        vm.prank(donors[0]);
        d.processDonation(charities[0], address(t18), amount, 0);
    }

    /// FINDING F1 [ACCEPTED]: the window is a fixed bucket that opens at the first donation after
    /// expiry, so up to ~2× dailyCap settles within seconds across a bucket boundary.
    function test_FINDING_F1_bucketBoundaryAllowsTwiceDailyCap() public {
        uint256 t0 = 1_796_000_000; // realistic chain time: the first donation opens a fresh bucket
        _donate(t0, 1e15); // opens bucket at t0
        uint256 t = t0 + 1 days - 5;
        uint256 inWindow;
        for (uint256 i = 0; i < 4; i++) {
            _donate(t++, PER_TX); // fills bucket 1 in its last seconds
            inWindow += PER_TX;
        }
        t = t0 + 1 days; // bucket 2 opens one second later
        for (uint256 i = 0; i < 5; i++) {
            _donate(t++, PER_TX);
            inWindow += PER_TX;
        }
        // 4,500 units settled between t0+1d-5 and t0+1d+4 (9 s); dailyCap is 2,500
        require(inWindow <= DAILY, "F1: principal inside one sliding 24h window exceeds dailyCap");
    }

    /// FINDING F1 [ACCEPTED] (invariant form): the handler measures every successful donation
    /// against a strict sliding 24h sum; the fuzzer finds overruns.
    function invariant_FINDING_strictSlidingWindow() public view {
        require(h.slidingViolations() == 0, "F1: sliding 24h principal exceeded dailyCap");
    }
}
