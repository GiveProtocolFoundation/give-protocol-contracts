// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {DonationV3} from "../contracts/DonationV3.sol";
import {CharityRegistry} from "../contracts/CharityRegistry.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base} from "./base/Base.sol";

/// @title GIV-1045 · P2/P6 and "no upgrade surface" with the REAL 72h TimelockController as owner
contract Governance is Base {
    uint256 internal constant DELAY = 72 hours;
    TimelockController internal tl;
    DonationV3 internal d;
    CharityRegistry internal reg;
    address internal proposer;
    address internal pauser;

    function setUp() public {
        proposer = _actor("multisig", 0x5AFE);
        pauser = proposer; // the admin key is both, as in scripts/deploy-v2.cjs
        address[] memory p = new address[](1);
        p[0] = proposer;
        tl = new TimelockController(DELAY, p, p, address(0));
        reg = new CharityRegistry(address(tl));
        address[] memory toks = new address[](1);
        DonationV3.TokenConfig[] memory cfgs = new DonationV3.TokenConfig[](1);
        cfgs[0] = DonationV3.TokenConfig(true, 500 ether, 2500 ether, 0, 0, 1e15);
        d = new DonationV3(_actor("treasury", 0x7E0), address(tl), pauser, address(reg), toks, cfgs);
    }

    /// Every non-donation state-changing entry point, called by ANY address other than the
    /// timelock (including the timelock's own proposer), reverts OwnableUnauthorizedAccount.
    function testFuzz_P6_nonOwnerCannotConfigure(address caller, uint8 which, address a1, uint256 u1, uint256 u2, uint256 u3, bool b) public {
        if (caller == address(tl)) caller = proposer;
        bytes[15] memory calls = [
            abi.encodeCall(DonationV3.pause, ()),
            abi.encodeCall(DonationV3.unpause, ()),
            abi.encodeCall(DonationV3.setPauser, (a1)),
            abi.encodeCall(DonationV3.setCharityRegistry, (a1)),
            abi.encodeCall(DonationV3.setTokenConfig, (a1, b, u1, u2, u3)),
            abi.encodeCall(DonationV3.setTokenConfigs, (new address[](1), new DonationV3.TokenConfig[](1))),
            abi.encodeCall(DonationV3.updatePlatformFeeRate, (u1 % 1000)),
            abi.encodeCall(DonationV3.updateTreasury, (a1)),
            abi.encodeCall(Ownable.transferOwnership, (a1)),
            abi.encodeCall(Ownable.renounceOwnership, ()),
            abi.encodeCall(CharityRegistry.registerCharity, (a1)),
            abi.encodeCall(CharityRegistry.registerCharities, (new address[](2))),
            abi.encodeCall(CharityRegistry.updateCharityStatus, (a1, b)),
            abi.encodeCall(Ownable.transferOwnership, (a1)),
            abi.encodeCall(Ownable.renounceOwnership, ())
        ];
        uint256 w = which % 15;
        address target = w < 10 ? address(d) : address(reg);
        bytes4 err = Ownable.OwnableUnauthorizedAccount.selector;
        if (w < 2) {
            // pause/unpause belong to the pauser; even the timelock is refused
            err = DonationV3.NotPauser.selector;
            if (caller == pauser) caller = address(tl);
        }
        vm.prank(caller);
        (bool ok, bytes memory ret) = target.call(calls[w]);
        require(!ok, "P6: non-owner call succeeded");
        require(_eq(ret, abi.encodeWithSelector(err, caller)), "P6: unexpected revert reason");
    }

    /// Fee changes only via the timelock, not before 72h, and never above MAX_FEE_RATE.
    function testFuzz_P2_feeOnlyViaTimelock(uint256 rate, uint256 early) public {
        rate = rate % 1000;
        early = early % DELAY;
        bytes memory data = abi.encodeCall(DonationV3.updatePlatformFeeRate, (rate));
        vm.prank(proposer);
        tl.schedule(address(d), 0, data, bytes32(0), bytes32(rate), DELAY);
        vm.warp(block.timestamp + early);
        vm.prank(proposer);
        (bool ok, ) = address(tl).call(abi.encodeCall(TimelockController.execute, (address(d), 0, data, bytes32(0), bytes32(rate))));
        require(!ok, "executed before the 72h delay");
        vm.warp(block.timestamp + DELAY);
        vm.prank(proposer);
        (ok, ) = address(tl).call(abi.encodeCall(TimelockController.execute, (address(d), 0, data, bytes32(0), bytes32(rate))));
        if (rate <= 500) require(ok && d.platformFeeRate() == rate, "valid fee not applied");
        else require(!ok && d.platformFeeRate() == 50, "fee above MAX_FEE_RATE applied");
    }

    /// Finding F6 (fixed): the admin key pauses at once but cannot change the fee or treasury itself.
    function test_F6_adminKeyOnlyPausesInstantly() public {
        vm.prank(pauser);
        d.pause();
        require(d.paused(), "pauser could not pause at once");
        vm.prank(pauser);
        d.unpause();
        vm.prank(pauser);
        (bool fee, ) = address(d).call(abi.encodeCall(DonationV3.updatePlatformFeeRate, (500)));
        vm.prank(pauser);
        (bool tre, ) = address(d).call(abi.encodeCall(DonationV3.updateTreasury, (pauser)));
        require(!fee && !tre, "F6: fee or treasury changed without the 72h delay");
    }

    /// Observation O1 (fixed): not even the timelock can renounce ownership of either contract.
    function test_O1_renounceDisabled() public {
        vm.prank(address(tl));
        (bool a, ) = address(d).call(abi.encodeCall(Ownable.renounceOwnership, ()));
        vm.prank(address(tl));
        (bool b, ) = address(reg).call(abi.encodeCall(Ownable.renounceOwnership, ()));
        require(!a && !b, "O1: ownership renounced");
    }

    /// No upgrade surface: no DELEGATECALL / CALLCODE / SELFDESTRUCT in runtime code, no upgrade selectors.
    function test_noUpgradeSurface() public view {
        _scan(address(d));
        _scan(address(reg));
        bytes4[4] memory up = [bytes4(keccak256("upgradeTo(address)")), bytes4(keccak256("upgradeToAndCall(address,bytes)")), bytes4(keccak256("proxiableUUID()")), bytes4(keccak256("initialize()"))];
        for (uint256 i = 0; i < up.length; i++) {
            (bool ok, ) = address(d).staticcall(abi.encodePacked(up[i]));
            require(!ok, "upgrade selector answered");
        }
    }

    function _scan(address a) internal view {
        bytes memory c = a.code;
        for (uint256 i = 0; i < c.length; i++) {
            uint8 op = uint8(c[i]);
            if (op >= 0x60 && op <= 0x7f) {
                i += op - 0x5f;
                continue;
            }
            if (op == 0xfe) break; // metadata/data section follows INVALID
            require(op != 0xf4 && op != 0xf2 && op != 0xff, "forbidden opcode in runtime code");
        }
    }
}
