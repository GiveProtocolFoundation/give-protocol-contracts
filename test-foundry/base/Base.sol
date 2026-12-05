// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

/// @dev Minimal hand-declared Foundry cheatcode interface (GIV-1045). forge-std is deliberately
///      NOT a dependency: Foundry's runner discovers `setUp`, `test*`, `invariant_*`,
///      `targetContracts()` and `targetSelectors()` by ABI, so only the cheatcodes used here are
///      declared. Signatures follow the Foundry cheatcode spec.
interface Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function warp(uint256 newTimestamp) external;
    function prank(address msgSender) external;
    function deal(address account, uint256 newBalance) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
    function addr(uint256 privateKey) external pure returns (address);
    function label(address account, string calldata newLabel) external;
}

/// @dev Shape Foundry expects from `targetSelectors()`.
struct FuzzSelector {
    address addr;
    bytes4[] selectors;
}

abstract contract Base {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function _actor(string memory name, uint256 key) internal returns (address a) {
        a = vm.addr(key);
        vm.label(a, name);
    }

    function _eq(bytes memory a, bytes memory b) internal pure returns (bool) {
        return keccak256(a) == keccak256(b);
    }

    function _panic(uint256 code) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("Panic(uint256)", code);
    }

    function _error(string memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("Error(string)", reason);
    }
}
