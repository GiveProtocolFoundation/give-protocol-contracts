// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title MockERC20Decimals
 * @dev Test-only ERC20 mock with configurable decimals (e.g. 6 for USDC/USDT).
 */
contract MockERC20Decimals is ERC20, Ownable {
    uint8 private immutable CUSTOM_DECIMALS;

    /**
     * @dev Deploy a configurable-decimals mock ERC20 token for testing.
     * @param name_ Token name.
     * @param symbol_ Token symbol.
     * @param decimals_ Token decimal precision.
     */
    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_
    ) ERC20(name_, symbol_) Ownable(msg.sender) {
        CUSTOM_DECIMALS = decimals_;
    }

    /**
     * @dev Return the configured decimal precision.
     * @return The token decimal count.
     */
    function decimals() public view override returns (uint8) {
        return CUSTOM_DECIMALS;
    }

    /**
     * @dev Mint tokens to an address (for testing).
     * @param to The address to mint tokens to.
     * @param amount The amount to mint in token base units.
     */
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
