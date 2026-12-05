// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

// GIV-1045 property/fuzz harness mocks. These live OUTSIDE contracts/ on purpose:
// the V2 contracts are frozen for the external audit and are only imported here.
// Compiled only by hardhat.props.config.cjs (artifacts-props/), never by `npm test`.

import "../../contracts/DonationV3.sol";
import "../../contracts/CharityRegistry.sol";
import "../../contracts/GiveTimelockController.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Plain ERC20 with configurable decimals and open minting (6-dp USDC-like / 18-dp).
contract FuzzToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Fee-on-transfer token: burns `feeBps` of every transfer (the recipient gets less).
contract FeeOnTransferToken is ERC20 {
    uint256 public immutable feeBps;

    constructor(uint256 _feeBps) ERC20("FeeOnTransfer", "FOT") {
        feeBps = _feeBps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = (value * feeBps) / 10000;
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @dev transferFrom returns false without moving funds (non-reverting failure).
contract ReturnsFalseToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }
}

/// @dev USDT-style token: transferFrom has NO return value but does move funds.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(allowance[from][msg.sender] >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev ERC20 that, inside transferFrom, calls back into a target with arbitrary calldata
///      (e.g. DonationV3.processDonation / setTokenConfig) and records whether the callback
///      succeeded. The outer transfer then proceeds normally.
contract ReentrantToken is ERC20 {
    address public target;
    bytes public payload;
    bool public armed;
    bool public attempted;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    constructor() ERC20("Reentrant", "REE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address _target, bytes calldata _payload) external {
        target = _target;
        payload = _payload;
        armed = true;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (armed) {
            armed = false;
            attempted = true;
            (bool ok, bytes memory ret) = target.call(payload);
            reentrySucceeded = ok;
            reentryRevertData = ret;
        }
        return super.transferFrom(from, to, value);
    }
}

/// @dev Charity wallet contract that re-enters DonationV3 when it receives native value.
contract ReentrantNativeReceiver {
    address public target;
    bytes public payload;
    bool public armed;
    bool public attempted;
    bool public reentrySucceeded;
    bytes public reentryRevertData;

    function arm(address _target, bytes calldata _payload) external {
        target = _target;
        payload = _payload;
        armed = true;
    }

    receive() external payable {
        if (armed) {
            armed = false;
            attempted = true;
            (bool ok, bytes memory ret) = target.call{value: 0}(payload);
            reentrySucceeded = ok;
            reentryRevertData = ret;
        }
    }
}

/// @dev Receiver that rejects native value (charity or treasury that cannot accept ETH).
contract RejectingReceiver {
    receive() external payable {
        revert("no native");
    }
}
