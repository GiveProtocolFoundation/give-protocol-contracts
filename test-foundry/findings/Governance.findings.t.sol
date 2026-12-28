// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

// ============================================================================================
//  OPEN FINDINGS F5/F6. THESE TESTS ARE EXPECTED TO FAIL UNTIL A DECISION IS MADE.
//  Run: npm run test:fuzz:findings   (FOUNDRY_PROFILE=findings; excluded from every other run)
//
//  F5: the daily cap is shared by all donors of a token, so one party can use it up for everyone.
//  F6: DonationV3 is owned directly by the admin key (V2_AUDIT_SCOPE.md §5), not by the 72h
//      timelock, so fee, treasury and cap changes apply at once.
//  See docs/audit-prep/V2_FUZZ_REPORT.md §6.
// ============================================================================================

import {DonationV3} from "../../contracts/DonationV3.sol";
import {CharityRegistry} from "../../contracts/CharityRegistry.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Base} from "../base/Base.sol";

contract GovernanceFindings is Base {
    uint256 internal constant PER_TX = 0.5 ether;
    uint256 internal constant DAILY = 2.5 ether;

    DonationV3 internal d;
    address internal admin;
    address internal treasury;
    address internal charity;

    /// Same ownership split as scripts/deploy-v2.cjs: registry owned by the 72h timelock,
    /// DonationV3 owned by the admin key.
    function setUp() public {
        vm.warp(1_796_000_000);
        admin = _actor("admin", 0xAD);
        treasury = _actor("treasury", 0x7E0);
        charity = _actor("charity", 0xC4A);
        address[] memory p = new address[](1);
        p[0] = admin;
        TimelockController tl = new TimelockController(72 hours, p, p, address(0));
        CharityRegistry reg = new CharityRegistry(admin);
        vm.prank(admin);
        reg.registerCharity(charity);
        vm.prank(admin);
        reg.transferOwnership(address(tl));
        address[] memory toks = new address[](1); // address(0): native coin
        DonationV3.TokenConfig[] memory cfgs = new DonationV3.TokenConfig[](1);
        cfgs[0] = DonationV3.TokenConfig(true, PER_TX, DAILY, 0, 0, 1e15);
        d = new DonationV3(treasury, admin, address(reg), toks, cfgs);
    }

    /// FINDING F5 [OPEN]: a registered charity donates to itself five times. It gets 99.5% back
    /// each time, so 0.0125 units (0.5% of the cap) blocks every other donor until the window ends.
    function test_FINDING_F5_selfDonationBlocksOtherDonors() public {
        vm.deal(charity, 1 ether);
        for (uint256 i = 0; i < 5; i++) {
            vm.prank(charity);
            d.donateNative{value: PER_TX}(charity, 0);
        }
        require(charity.balance == 1 ether - (DAILY * 50) / 10_000, "unexpected attack cost");

        address donor = _actor("donor", 0xD0);
        vm.deal(donor, 1 ether);
        vm.prank(donor);
        (bool ok, ) = address(d).call{value: 1e15}(abi.encodeWithSignature("donateNative(address,uint256)", charity, 0));
        require(ok, "F5: one party used up the daily cap for every other donor");
    }

    /// FINDING F6 [OPEN]: with the deployed ownership, the admin key raises the fee to 5% and
    /// redirects the treasury in the same block, with no 72h notice.
    function test_FINDING_F6_adminChangesHaveNoDelay() public {
        vm.prank(admin);
        (bool fee, ) = address(d).call(abi.encodeCall(DonationV3.updatePlatformFeeRate, (500)));
        vm.prank(admin);
        (bool tre, ) = address(d).call(abi.encodeCall(DonationV3.updateTreasury, (admin)));
        require(!fee && !tre, "F6: fee and treasury changed without a delay");
    }
}
