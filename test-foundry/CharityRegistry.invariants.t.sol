// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {CharityRegistry} from "../contracts/CharityRegistry.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base, FuzzSelector} from "./base/Base.sol";

/// @dev Bounded handler: register / registerCharities (duplicates, address(0)) / updateCharityStatus
///      by owner and non-owners over a pool of 6 addresses + address(0), against an exact model.
contract RegistryHandler is Base {
    CharityRegistry public immutable reg;
    address public immutable owner;
    address[7] public pool;
    address[4] public others;
    mapping(address => bool) public mReg;
    mapping(address => bool) public mActive;
    uint256 public violations;
    string public firstViolation;
    uint256 public okCalls;

    constructor(CharityRegistry r, address o, address[7] memory p, address[4] memory x) {
        reg = r;
        owner = o;
        pool = p;
        others = x;
    }

    function _who(uint8 s) internal view returns (address) {
        return s % 4 == 3 ? others[(s / 4) % 4] : owner; // ~25% non-owner callers
    }

    function _check(bool ok, bytes memory ret, bytes memory exp, string memory what) internal returns (bool) {
        if (ok != (exp.length == 0) || (!ok && keccak256(ret) != keccak256(exp))) {
            violations++;
            if (bytes(firstViolation).length == 0) firstViolation = what;
            return false;
        }
        if (ok) okCalls++;
        return ok;
    }

    function register(uint8 c, uint8 i) external {
        address who = _who(c);
        address a = pool[i % 7];
        bytes memory exp;
        if (who != owner) exp = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who);
        else if (a == address(0)) exp = abi.encodeWithSignature("Error(string)", "Invalid charity address");
        else if (mReg[a]) exp = abi.encodeWithSignature("Error(string)", "Charity already registered");
        vm.prank(who);
        (bool ok, bytes memory ret) = address(reg).call(abi.encodeCall(CharityRegistry.registerCharity, (a)));
        if (_check(ok, ret, exp, "[R4/R5] registerCharity")) (mReg[a], mActive[a]) = (true, true);
    }

    function registerBatch(uint8 c, uint8[] calldata idx) external {
        address who = _who(c);
        uint256 n = idx.length > 6 ? 6 : idx.length;
        address[] memory list = new address[](n);
        for (uint256 k = 0; k < n; k++) list[k] = pool[idx[k] % 7];
        bytes memory exp = who != owner ? abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who) : bytes("");
        vm.prank(who);
        (bool ok, bytes memory ret) = address(reg).call(abi.encodeCall(CharityRegistry.registerCharities, (list)));
        if (_check(ok, ret, exp, "[R4/R5] registerCharities"))
            for (uint256 k = 0; k < n; k++) if (list[k] != address(0) && !mReg[list[k]]) (mReg[list[k]], mActive[list[k]]) = (true, true);
    }

    function setStatus(uint8 c, uint8 i, bool s) external {
        address who = _who(c);
        address a = pool[i % 7];
        bytes memory exp;
        if (who != owner) exp = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who);
        else if (!mReg[a]) exp = abi.encodeWithSelector(CharityRegistry.CharityNotRegistered.selector, a);
        vm.prank(who);
        (bool ok, bytes memory ret) = address(reg).call(abi.encodeCall(CharityRegistry.updateCharityStatus, (a, s)));
        if (_check(ok, ret, exp, "[R4/R5] updateCharityStatus")) mActive[a] = s;
    }
}

/// @title GIV-1045 · CharityRegistry invariant campaign (second target)
contract CharityRegistryInvariants is Base {
    CharityRegistry internal reg;
    RegistryHandler internal h;
    address internal owner;

    function setUp() public {
        owner = _actor("gov(timelock)", 0xA11CE);
        reg = new CharityRegistry(owner);
        address[7] memory p;
        for (uint256 i = 0; i < 6; i++) p[i] = vm.addr(0xC000 + i);
        address[4] memory x = [vm.addr(0xB0), vm.addr(0xB1), vm.addr(0xB2), vm.addr(0xB3)];
        h = new RegistryHandler(reg, owner, p, x);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(h);
    }

    function targetSelectors() public view returns (FuzzSelector[] memory s) {
        bytes4[] memory sel = new bytes4[](3);
        sel[0] = RegistryHandler.register.selector;
        sel[1] = RegistryHandler.registerBatch.selector;
        sel[2] = RegistryHandler.setStatus.selector;
        s = new FuzzSelector[](1);
        s[0] = FuzzSelector(address(h), sel);
    }

    /// R1 isActive ⇒ isRegistered · R2 wallet == identity · R3 registration is permanent and
    /// matches the model · R4 owner unchanged · R5 exact outcomes
    function invariant_R1_to_R5() public view {
        require(reg.owner() == owner, "[R4] owner changed");
        require(h.violations() == 0, h.firstViolation());
        for (uint256 i = 0; i < 7; i++) {
            address a = h.pool(i);
            (bool r, address w, bool act) = reg.getCharityInfo(a);
            require(r == h.mReg(a), "[R3] registration drift");
            require(act == (h.mReg(a) && h.mActive(a)), "[R5] active drift");
            if (act) require(r, "[R1] active but unregistered");
            if (r) require(w == a, "[R2] wallet != identity");
        }
    }
}
