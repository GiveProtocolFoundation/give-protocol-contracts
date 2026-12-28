// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {DonationV3} from "../contracts/DonationV3.sol";
import {CharityRegistry} from "../contracts/CharityRegistry.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Base} from "./base/Base.sol";
import "./mocks/Mocks.sol";

/// @title GIV-1045 · P8 adversarial tokens and receivers (Foundry fuzz tests)
/// @notice Each test states what DonationV3 does: REVERT or ACCEPT. See V2_FUZZ_REPORT.md §P8.
contract DonationV3Adversarial is Base {
    DonationV3 internal d;
    CharityRegistry internal reg;
    address internal gov;
    address internal donor;
    address internal charity;
    address internal treasury;

    function setUp() public {
        gov = _actor("gov", 0xA11CE);
        donor = _actor("donor", 0xD0);
        charity = _actor("charity", 0xC0);
        treasury = _actor("treasury", 0x7E0);
        reg = new CharityRegistry(gov);
        vm.prank(gov);
        reg.registerCharity(charity);
        d = new DonationV3(treasury, gov, gov, address(reg), new address[](0), new DonationV3.TokenConfig[](0));
        vm.prank(gov);
        d.setTokenConfig(address(0), true, 1000 ether, 1e30, 1);
        vm.deal(donor, 1e30);
    }

    function _enable(address token) internal {
        vm.prank(gov);
        d.setTokenConfig(token, true, 1e27, 1e30, 1);
    }

    function _bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    /// P8a: token re-enters DonationV3 from inside transferFrom → inner call REVERTS, outer settles once.
    function testFuzz_P8a_reentrantToken(uint256 amount, uint8 which) public {
        amount = _bound(amount, 1, 1e24);
        ReentrantToken t = new ReentrantToken();
        _enable(address(t));
        t.mint(donor, 1e27);
        vm.prank(donor);
        t.approve(address(d), type(uint256).max);
        bytes[4] memory payloads = [
            abi.encodeWithSignature("processDonation(address,address,uint256,uint256,bytes32)", charity, address(t), 1, 0, bytes32(0)),
            abi.encodeWithSignature("donateNative(address,uint256)", charity, 0),
            abi.encodeCall(DonationV3.setTokenConfig, (address(t), true, 1, 1, 1)),
            abi.encodeCall(DonationV3.updateTreasury, (address(t)))
        ];
        uint256 w = which % 4;
        t.arm(address(d), payloads[w]);
        uint256 before = t.balanceOf(charity);
        vm.prank(donor);
        d.processDonation(charity, address(t), amount, 0);
        require(t.attempted() && !t.reentrySucceeded(), "P8a: re-entry succeeded");
        bytes memory exp = w < 2
            ? abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector)
            : abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(t));
        require(_eq(t.reentryRevertData(), exp), "P8a: unexpected re-entry revert reason");
        require(t.balanceOf(charity) - before == amount - (amount * 50) / 10_000, "P8a: settlement");
        require(t.balanceOf(address(d)) == 0, "P8a: residual");
    }

    /// P8b: native charity contract re-enters on receive → inner REVERTS, outer settles once.
    function testFuzz_P8b_reentrantNativeReceiver(uint256 value) public {
        value = _bound(value, 1, 1000 ether);
        ReentrantNativeReceiver r = new ReentrantNativeReceiver();
        vm.prank(gov);
        reg.registerCharity(address(r));
        r.arm(address(d), abi.encodeWithSignature("donateNative(address,uint256)", address(r), 0));
        vm.prank(donor);
        d.donateNative{value: value}(address(r), 0);
        require(r.attempted() && !r.reentrySucceeded(), "P8b: re-entry succeeded");
        require(_eq(r.reentryRevertData(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector)), "P8b: reason");
        require(address(r).balance == value - (value * 50) / 10_000, "P8b: settlement");
        require(address(d).balance == 0, "P8b: residual");
    }

    /// P8c: fee-on-transfer (1%) → ACCEPTED. Recipients get less than DonationV3 records.
    function testFuzz_P8c_feeOnTransfer_accepted_overstates(uint256 amount, uint256 tip) public {
        amount = _bound(amount, 1, 1e24);
        tip = _bound(tip, 0, 1e24);
        FeeOnTransferToken t = new FeeOnTransferToken(100);
        _enable(address(t));
        t.mint(donor, 1e27);
        vm.prank(donor);
        t.approve(address(d), type(uint256).max);
        vm.prank(donor);
        d.processDonation(charity, address(t), amount, tip);
        uint256 fee = (amount * 50) / 10_000;
        uint256 net = amount - fee;
        require(t.balanceOf(charity) == net - (net * 100) / 10_000, "P8c: charity receipt");
        require(t.balanceOf(treasury) == (fee + tip) - ((fee + tip) * 100) / 10_000, "P8c: treasury receipt");
        require(d.totalReceived(charity) == net, "P8c: recorded net (pre transfer-fee)");
        require(t.balanceOf(address(d)) == 0, "P8c: residual");
    }

    /// P8d: transferFrom returns false → REVERTS SafeERC20FailedOperation, no state change.
    function testFuzz_P8d_returnsFalse_reverts(uint256 amount) public {
        amount = _bound(amount, 1, 1e24);
        ReturnsFalseToken t = new ReturnsFalseToken();
        _enable(address(t));
        t.mint(donor, 1e27);
        vm.prank(donor);
        t.approve(address(d), type(uint256).max);
        vm.prank(donor);
        (bool ok, bytes memory ret) = address(d).call(abi.encodeWithSignature("processDonation(address,address,uint256,uint256)", charity, address(t), amount, 0));
        require(!ok, "P8d: accepted");
        require(_eq(ret, abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(t))), "P8d: reason");
        (, , , , uint256 vol, ) = d.tokenConfigs(address(t));
        require(vol == 0 && d.totalReceived(charity) == 0, "P8d: state changed");
    }

    /// P8e: USDT-style (no return value) → ACCEPTED, exact conservation.
    function testFuzz_P8e_noReturnValue_accepted(uint256 amount, uint256 tip) public {
        amount = _bound(amount, 1, 1e24);
        tip = _bound(tip, 0, 1e24);
        NoReturnToken t = new NoReturnToken();
        _enable(address(t));
        t.mint(donor, 1e27);
        vm.prank(donor);
        t.approve(address(d), type(uint256).max);
        vm.prank(donor);
        d.processDonation(charity, address(t), amount, tip);
        require(t.balanceOf(charity) + t.balanceOf(treasury) == amount + tip, "P8e: conservation");
        require(t.balanceOf(charity) == amount - (amount * 50) / 10_000, "P8e: net");
        require(t.balanceOf(address(d)) == 0, "P8e: residual");
    }

    /// P8f: native charity / treasury that rejects value → REVERTS.
    function testFuzz_P8f_rejectingReceivers(uint256 value) public {
        value = _bound(value, 200, 1000 ether); // >= 200 wei so the 0.5% fee is non-zero
        RejectingReceiver rj = new RejectingReceiver();
        vm.prank(gov);
        reg.registerCharity(address(rj));
        vm.prank(donor);
        (bool ok, bytes memory ret) = address(d).call{value: value}(abi.encodeWithSignature("donateNative(address,uint256)", address(rj), 0));
        require(!ok && _eq(ret, _error("Transfer to charity failed")), "P8f: charity");
        vm.prank(gov);
        d.updateTreasury(address(rj));
        vm.prank(donor);
        (ok, ret) = address(d).call{value: value}(abi.encodeWithSignature("donateNative(address,uint256)", charity, 0));
        require(!ok && _eq(ret, _error("Transfer to treasury failed")), "P8f: treasury");
    }

    /// P1 corollary: no receive/fallback — direct native transfers revert.
    function testFuzz_noDirectNative(uint256 value) public {
        value = _bound(value, 1, 1e24);
        vm.prank(donor);
        (bool ok, ) = address(d).call{value: value}("");
        require(!ok && address(d).balance == 0, "direct native accepted");
    }

    /// Finding F2 (fixed): re-config, including disable and re-enable, keeps the window and volume.
    function test_F2_reconfigKeepsDailyVolume() public {
        vm.warp(1_796_000_000);
        vm.prank(gov);
        d.setTokenConfig(address(0), true, 5 ether, 10 ether, 1);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(donor);
            d.donateNative{value: 5 ether}(charity, 0);
        }
        vm.warp(block.timestamp + 1 hours);
        vm.prank(gov);
        d.setTokenConfig(address(0), false, 0, 0, 0);
        vm.prank(gov);
        d.setTokenConfig(address(0), true, 5 ether, 10 ether, 1);
        (, , , uint256 start, uint256 vol, ) = d.tokenConfigs(address(0));
        require(start == 1_796_000_000 && vol == 10 ether, "F2: re-config reset the daily window");
        vm.prank(donor);
        (bool ok, ) = address(d).call{value: 1}(abi.encodeWithSignature("donateNative(address,uint256)", charity, 0));
        require(!ok, "F2: donation above dailyCap after re-config");
    }
}
