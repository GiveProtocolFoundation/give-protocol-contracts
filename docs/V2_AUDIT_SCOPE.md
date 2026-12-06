# V2 Scope — External Audit Readiness (GIV-1036 / GIV-1044)

**Status:** V2 Candidate Scope — re-scoped (2026-11-27) for USDC/USDT support (`minDonation` in `TokenConfig`; `MINIMUM_DONATION` removed). See §1 change note.  
**Architecture Direction:** Board-Closed Option A (Non-Upgradeable V2 Donation Contract + Standalone Non-Upgradeable CharityRegistry)  
**Target Compiler:** Solidity `0.8.22` (Optimizer: enabled, 200 runs)  
**OpenZeppelin Dependency:** `@openzeppelin/contracts` `5.4.0`

---

## 1. Executive Summary

Per the Board-closed engineering direction (2026-10-19) and MVP Engineering Plan §3 (`GIV-1033` / `GIV-1044`), Give Protocol's V2 direct donation architecture moves to a **strictly non-upgradeable** model (**Option A** — no UUPS proxy, no `Initializable`, no storage gap).

> **Scope change (2026-11-27, un-freeze / re-scope):** To enable 6-decimal stablecoin donations (USDC/USDT), `DonationV3` replaces the hardcoded `MINIMUM_DONATION = 1e15` constant with a per-token `minDonation` field on `TokenConfig` (gross, pre-fee, token units). This is a contract change, not a config tweak, and re-scopes `DonationV3` for re-audit of the changed file.

The V2 audit scope bundles four mandatory MVP requirements into a frozen, self-contained contract pair:
1. **`contracts/CharityRegistry.sol` (MVP-SEC-05):** Standalone, non-upgradeable registry of verified charity addresses owned by the 72-hour `TimelockController`. Decouples charity registration state from donation processing so future donation contract deployments never require re-registering charities.
2. **`contracts/DonationV3.sol` (GIV-1044):** Standalone, non-upgradeable V2 donation contract consuming `CharityRegistry`.
   - **MVP-DON-04 (Cause/Program Identifier):** Threads `bytes32 causeId` through ERC20 and native donation entry points, tax receipts, and emits `causeId` (indexed) in `DonationProcessed`. Backwards-compatible overloads default `causeId` to `bytes32(0)`.
   - **MVP-SEC-02 (Per-Token Allowlist, Caps & Minimum):** Enforces a deny-by-default token allowlist (`tokenConfigs[token].enabled == false` unless explicitly enabled) alongside a per-transaction principal cap (`perTxCap > 0`), a rolling 24-hour (`CAP_WINDOW = 24 hours`) cumulative principal cap (`dailyCap >= perTxCap`), and a per-token gross (pre-fee) minimum donation (`minDonation > 0`, token units). Stage-1 reference parameters: `$500` / tx, `$2,500` / 24h; 6-decimal stablecoins use `minDonation = 1e6` ($1).
   - **MVP-DON-02 (0.5% Platform Fee Invariant):** Hard-sets `platformFeeRate = 50` (50 bps = 0.5%, `DEFAULT_FEE_RATE = 50`) in the constructor with an on-chain `require(platformFeeRate == DEFAULT_FEE_RATE, "Fee invariant")` post-init check, and a post-deploy `platformFeeRate() == 50` check in `scripts/deploy-universal.cjs`.

---

## 2. Frozen Files in Scope for External Audit (GIV-1036)

| File | Role | Upgradeability | Governance Owner |
|------|------|----------------|------------------|
| `contracts/CharityRegistry.sol` | Canonical per-chain charity registration & active-status registry | **Non-upgradeable** (`Ownable`) | 72h `TimelockController` |
| `contracts/DonationV3.sol` | Direct ERC20 & native donation processor with causeId, per-token caps/allowlist/minimum, and on-chain tax receipts | **Non-upgradeable** (`Ownable`, `ReentrancyGuard`, `Pausable`) | 72h `TimelockController` |
| `contracts/GiveTimelockController.sol` | OpenZeppelin `TimelockController` artifact wrapper used for 72h fund-holding governance | **Non-upgradeable** | Self-governing (multisig proposer/executor) |

### Legacy / Sibling Contracts (Context Only)
- `contracts/DurationDonation.sol`: V1 UUPS upgradeable donation contract (retained for V1 storage-layout and upgrade regression tests; live V1 proxy mutations remain frozen under `GIV-1035`).
- `contracts/PortfolioFunds.sol`, `contracts/CharityScheduledDistribution.sol`, `contracts/DistributionExecutor.sol`, `contracts/VolunteerVerification.sol`, `contracts/FiatDonationAttestation.sol`: Separate protocol modules outside the V2 direct-donation replacement pair.

---

## 3. Core Invariants & Security Properties (`DonationV3`)

1. **No Upgrade Surface (Option A):**
   - `DonationV3` inherits only from `@openzeppelin/contracts/access/Ownable.sol`, `ReentrancyGuard.sol`, and `Pausable.sol`.
   - It contains no `delegatecall`, no `UUPSUpgradeable`, no `Initializable`, and no `_authorizeUpgrade`.
2. **Settlement Conservation & Fee Precision (MVP-DON-02):**
   - For every ERC20 donation of principal `charityAmount` and optional `platformTip`:
     - `mandatoryFee = (charityAmount * platformFeeRate) / 10000`
     - `netToCharity = charityAmount - mandatoryFee`
     - `totalToTreasury = mandatoryFee + platformTip`
     - `netToCharity + totalToTreasury == charityAmount + platformTip` (exact conservation; zero dust retained by `DonationV3`).
   - For every native donation with `msg.value` and `platformTip <= msg.value`:
     - `charityAmount = msg.value - platformTip`
     - `netToCharity + totalToTreasury == msg.value` (exact conservation; contract holds zero balance after execution).
   - `platformFeeRate` is initialized to `50` (0.5%) and checked via `require(platformFeeRate == DEFAULT_FEE_RATE, "Fee invariant")` in the constructor, bounded above by `MAX_FEE_RATE = 500` (5%).
3. **Deny-by-Default Token Allowlist, Per-Token Gross Minimum & Rolling 24h Caps (MVP-SEC-02):**
   - Every token address (including `address(0)` for native currency) defaults to `enabled = false`.
   - `_checkTokenCaps(token, charityAmount)` executes prior to any external token/native transfer (Checks-Effects-Interactions):
     - Reverts with `TokenNotAllowed(token)` if `!cfg.enabled`.
     - Reverts with `InvalidAmount(0, "Token minimum not configured")` if `cfg.minDonation == 0` (defense-in-depth against an unmigrated config).
     - Reverts with `InvalidAmount(charityAmount, "Donation amount too small")` if `charityAmount < cfg.minDonation` — checked on the GROSS (pre-fee) amount.
     - Reverts with `ExceedsPerTxCap(token, charityAmount, cfg.perTxCap)` if `charityAmount > cfg.perTxCap`.
     - Resets `cfg.dailyWindowStart = block.timestamp` and `cfg.dailyVolume = 0` when `block.timestamp >= cfg.dailyWindowStart + 24 hours`.
     - Reverts with `ExceedsDailyCap(token, charityAmount, cfg.dailyVolume, cfg.dailyCap)` if `cfg.dailyVolume + charityAmount > cfg.dailyCap`.
   - Deployment (`scripts/deploy-universal.cjs`) initializes the Stage-1 allowlist/caps atomically from `scripts/stage1-token-config.cjs`; a chain without a reviewed config is refused at deploy time, because an unconfigured `tokenConfigs` is deny-by-default and would accept no donations.
4. **Separated Charity Validation (MVP-SEC-05):**
   - `_requireActiveCharity(charity)` queries `charityRegistry.isRegistered(charity)` and `charityRegistry.isActive(charity)` on the standalone `CharityRegistry`.
   - `charityRegistry` is set either at construction or once via `setCharityRegistry` (`require(address(charityRegistry) == address(0))`) and cannot be repointed afterward.
5. **Cause / Program Attribution (MVP-DON-04 — Event Shape Frozen):**
   - `DonationProcessed` has canonical ABI signature `DonationProcessed(address,address,address,uint256,uint256,uint256,uint256,bytes32,bytes32)` with `donor`, `charity`, and `causeId` indexed (3 indexed topics).
   - `causeId` is an opaque `bytes32` program/cause identifier (`bytes32(0)` denotes an unrestricted/general charity donation). Platform fee calculation (`platformFeeRate = 50` bps / 0.5%) is identical for designated and unrestricted donations.
   - `TaxReceipt` stores `causeId` on-chain alongside beneficiary and tax-deductible totals, and `causeId` is included in `donationId` derivation.
   - All ERC20 and native entry points accept `causeId`, with backwards-compatible overloads defaulting to `bytes32(0)`. No Solidity changes are required for webapp/fiat cause-designation integration (`give-protocol-contracts#39`).
6. **Reentrancy & Checks-Effects-Interactions:**
   - All donation entry points are guarded by `nonReentrant` and `whenNotPaused`.
   - Rolling cap state (`dailyVolume`, `dailyWindowStart`), `totalReceived`, `donations`, `_donationNonce`, and `taxReceipts` are updated before external token or native transfers.

---

### Static-analysis dispositions

The following Slither alerts on the frozen scope are accepted and documented for the
auditor; each is either a false positive or an intentional design choice.

| Alert | Location | Disposition |
|---|---|---|
| `timestamp` — rolling 24h window | `DonationV3._checkTokenCaps` | Intentional: the cap is a rolling calendar window; miner drift of seconds is immaterial to a cumulative principal cap. Suppressed with `// slither-disable-next-line timestamp`. |
| `low-level-calls` — native value transfers | `DonationV3._donateNative` | Intentional: ETH/AVAX/POL cannot be sent via `SafeERC20`; both `call{value:}` return values are checked with `require`. Suppressed with `// slither-disable-next-line low-level-calls`. |
| `timestamp` notices on constructor / `setTokenConfigs` | `DonationV3` | False positive from the old post-write `assert` checks; those checks were removed (config writes are validated in `_setTokenConfig`). |

---

## 4. Verification & Test Suite

- **Unit & Invariant Tests:** `test/DonationV3.test.js` covers:
  - Non-upgradeability surface check (`upgradeToAndCall`, `initialize`, `proxiableUUID` absent).
  - Constructor initialization, `platformFeeRate == 50` invariant check, per-token `minDonation` exposed and tested, and deferred set-once `CharityRegistry` wiring.
  - `causeId` event-shape freeze guard (canonical `DonationProcessed` signature, topic0 hash, and indexed topic positions), indexed `causeId` log filtering, 0.5% fee parity between designated and unrestricted donations, `TaxReceipt.causeId` storage, and `causeId` emission across all ERC20 (`processDonation`, `processDonationWithPercentageTip`, `processDonationWithSuggestedTip`) and native (`donateNative`) paths plus all backwards-compatible `bytes32(0)` overloads.
  - Standalone `CharityRegistry` consumption and multi-instance registry sharing without re-registering charities.
  - Deny-by-default token allowlist, Stage-1 per-tx cap (`500` units), rolling-24h daily cap (`2,500` units), per-token gross minimum (incl. a 6-decimal `100e6` == $100 settlement and below-minimum revert), window expiry reset, batch config updates, and pause/unpause controls.
- **Deploy-config Tests:** `test/Stage1TokenConfig.test.js` verifies the Stage-1 resolver, the `MOCK` resolution, the "refuse to deploy unconfigured chain" guard, and the per-chain cap values used by `deploy-universal.cjs`.
- **Registry Tests:** `test/CharityRegistry.test.js` verifies standalone registry deployment, registration, batch migration, status updates, and ownership transfer.
- **Registry Separation Tests (`MVP-SEC-05`):** `test/MvpSec05RegistrySeparation.test.js` verifies multi-charity routing across two distinct `DonationV3` instances pointing at the same `CharityRegistry` with zero re-entry (ERC20 and native), sole admin-key write access gated through the 72h `TimelockController`, and simultaneous deactivation propagation across both donation instances.

---

## Registry Separation Confirmation & Testnet Proof (`MVP-SEC-05`)

1. **Audit Scope Inclusion:** `contracts/CharityRegistry.sol` (113 lines, single `Ownable` inheritance, non-upgradeable, no external calls) is explicitly included in the frozen external audit scope in §2 alongside `contracts/DonationV3.sol` and `contracts/GiveTimelockController.sol`.
2. **Governance Reconciliation ("Writable Only by the Admin Key" vs Timelock-Owned):** Consistent with the `MVP-SEC-04` / `MVP-CHR-07` governance decision, `CharityRegistry` is owned by the 72-hour `GiveTimelockController` (`259200s` delay), where the Option A hardware-wallet admin key is the sole `PROPOSER_ROLE`, `EXECUTOR_ROLE`, and `CANCELLER_ROLE` (and `TIMELOCK_ADMIN_ROLE` is self-administered by the timelock, `admin = address(0)`). No other key can write to `CharityRegistry`, and direct EOA calls (including from the admin key) revert with `OwnableUnauthorizedAccount` so every charity addition or wallet rotation passes through the un-waivable 72-hour hold.
3. **Base Sepolia Testnet Proof (2026-12-06):** Reproducible via `scripts/prove-registry-separation-testnet.cjs` and recorded in `deployments/mvp-sec-05-baseSepolia-proof.json` (Base Sepolia, chainId `84532`, blocks `68331639–68331750`):
   - `TimelockController (72h)`: `0xE8c8097310B174Ff2cA2D821975A650C59321804`
   - `CharityRegistry`: `0xCF03310083b258e75D18753b2E7163533F1a1163` (3 charities registered once in batch tx `0x7fbe61324367962c47427d6ab0bd1cf8af4a009b87ebc5a882be3abf248f841c`; ownership transferred to 72h timelock in tx `0x3cb76a6c65b0069ad13658038c1af28a537f8c2f1d3b86a99e2be99242d23534`)
   - `DonationV3` Instance #1: `0x7C46318928A223242a6569B074A3e5866A952649` (routed ERC20 donations to all 3 charities + native ETH donation)
   - `DonationV3` Instance #2: `0x227A261007508563bC6dD4dC737563D381422f9e` (distinct deployment pointing at the same `CharityRegistry`; routed ERC20 donations to all 3 charities + native ETH donation with **0 registry writes/events** after lock at block `68331658`, exact 0.5% fee / 99.5% net conservation, and `CharityNotRegistered` revert on unregistered addresses).
