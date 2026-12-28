# V2 Scope — External Audit Readiness (GIV-1036 / GIV-1044)

**Status:** V2 Candidate Scope. Last re-scoped 2026-12-28 for the audit-prep fixes (timelock owner with instant pauser, cap window kept on re-config, renounce disabled); before that 2026-11-27 for USDC/USDT support. See the §1 change notes.  
**Architecture Direction:** Board-Closed Option A (Non-Upgradeable V2 Donation Contract + Standalone Non-Upgradeable CharityRegistry)  
**Target Compiler:** Solidity `0.8.22` (Optimizer: enabled, 200 runs)  
**OpenZeppelin Dependency:** `@openzeppelin/contracts` `5.4.0`

---

## 1. Executive Summary

Per the Board-closed engineering direction (2026-10-19) and MVP Engineering Plan §3 (`GIV-1033` / `GIV-1044`), Give Protocol's V2 direct donation architecture moves to a **strictly non-upgradeable** model (**Option A** — no UUPS proxy, no `Initializable`, no storage gap).

> **Scope change (2026-11-27, un-freeze / re-scope):** To enable 6-decimal stablecoin donations (USDC/USDT), `DonationV3` replaces the hardcoded `MINIMUM_DONATION = 1e15` constant with a per-token `minDonation` field on `TokenConfig` (gross, pre-fee, token units). This is a contract change, not a config tweak, and re-scopes `DonationV3` for re-audit of the changed file.

> **Scope change (2026-12-28, audit-prep findings F2, F6 and O1; approved by Rodrigo):**
> - `DonationV3` is owned by the 72h `TimelockController` again. A new `pauser` role, held by the admin key, can `pause()` and `unpause()` at once and can do nothing else. Fee, treasury, token-config and pauser changes now wait 72 hours. The constructor takes a new third argument, `initialPauser`.
> - Changing a token's config keeps `dailyWindowStart` and `dailyVolume`, so it never grants a fresh `dailyCap`.
> - `renounceOwnership()` always reverts on `DonationV3` and `CharityRegistry`.
>
> `DonationProcessed` and every donation entry point are unchanged. Contracts deployed before this change (`deployments/v2/`) are the previous version and must be redeployed.

The V2 audit scope bundles four mandatory MVP requirements into a frozen, self-contained contract pair:
1. **`contracts/CharityRegistry.sol` (MVP-SEC-05):** Standalone, non-upgradeable registry of verified charity addresses owned by the 72-hour `TimelockController`. Decouples charity registration state from donation processing so future donation contract deployments never require re-registering charities.
2. **`contracts/DonationV3.sol` (GIV-1044):** Standalone, non-upgradeable V2 donation contract consuming `CharityRegistry`.
   - **MVP-DON-04 (Cause/Program Identifier):** Threads `bytes32 causeId` through ERC20 and native donation entry points, tax receipts, and emits `causeId` (indexed) in `DonationProcessed`. Backwards-compatible overloads default `causeId` to `bytes32(0)`.
   - **MVP-SEC-02 (Per-Token Allowlist, Caps & Minimum):** Enforces a deny-by-default token allowlist (`tokenConfigs[token].enabled == false` unless explicitly enabled) alongside a per-transaction principal cap (`perTxCap > 0`), a cumulative principal cap per fixed 24-hour window (`CAP_WINDOW = 24 hours`, `dailyCap >= perTxCap`; see §3.3), and a per-token gross (pre-fee) minimum donation (`minDonation > 0`, token units). Stage-1 reference parameters: `$500` / tx, `$2,500` / 24h; 6-decimal stablecoins use `minDonation = 1e6` ($1).
   - **MVP-DON-02 (0.5% Platform Fee Invariant):** Hard-sets `platformFeeRate = 50` (50 bps = 0.5%, `DEFAULT_FEE_RATE = 50`) in the constructor with an on-chain `require(platformFeeRate == DEFAULT_FEE_RATE, "Fee invariant")` post-init check, and a post-deploy `platformFeeRate() == 50` check in `scripts/deploy-universal.cjs`.

---

## 2. Frozen Files in Scope for External Audit (GIV-1036)

| File | Role | Upgradeability | Governance Owner |
|------|------|----------------|------------------|
| `contracts/CharityRegistry.sol` | Canonical per-chain charity registration & active-status registry | **Non-upgradeable** (`Ownable`) | 72h `TimelockController` (Option A hardware-wallet proposer/executor/canceller) |
| `contracts/DonationV3.sol` | Direct ERC20 & native donation processor with causeId, per-token caps/allowlist/minimum, and on-chain tax receipts | **Non-upgradeable** (`Ownable`, `ReentrancyGuard`, `Pausable`) | 72h `TimelockController`; the Option A hardware-wallet admin key is the `pauser` (instant `pause`/`unpause` only) |
| `contracts/GiveTimelockController.sol` | OpenZeppelin `TimelockController` artifact wrapper used for 72h fund-holding governance | **Non-upgradeable** | Self-governing (Option A hardware-wallet proposer/executor/canceller; multisig post-MVP) |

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
3. **Deny-by-Default Token Allowlist, Per-Token Gross Minimum & 24h-Window Caps (MVP-SEC-02):**
   - Every token address (including `address(0)` for native currency) defaults to `enabled = false`.
   - `_checkTokenCaps(token, charityAmount)` executes prior to any external token/native transfer (Checks-Effects-Interactions):
     - Reverts with `TokenNotAllowed(token)` if `!cfg.enabled`.
     - Reverts with `InvalidAmount(0, "Token minimum not configured")` if `cfg.minDonation == 0` (defense-in-depth against an unmigrated config).
     - Reverts with `InvalidAmount(charityAmount, "Donation amount too small")` if `charityAmount < cfg.minDonation` — checked on the GROSS (pre-fee) amount.
     - Reverts with `ExceedsPerTxCap(token, charityAmount, cfg.perTxCap)` if `charityAmount > cfg.perTxCap`.
     - Resets `cfg.dailyWindowStart = block.timestamp` and `cfg.dailyVolume = 0` when `block.timestamp >= cfg.dailyWindowStart + 24 hours`.
     - Reverts with `ExceedsDailyCap(token, charityAmount, cfg.dailyVolume, cfg.dailyCap)` if `cfg.dailyVolume + charityAmount > cfg.dailyCap`.
   - The window is **fixed, not sliding**: it opens at the first donation after the previous window expires. Up to about 2x `dailyCap` can therefore settle within any 24 hours that cross a window boundary (finding F1, accepted 2026-12-28).
   - `dailyCap` is one allowance per token per chain, shared by all donors (finding F5, accepted 2026-12-28). Launch caps must allow for expected daily volume.
   - `setTokenConfig(s)` leaves `dailyWindowStart` and `dailyVolume` unchanged. If `dailyCap` is lowered below the volume already used, no further donation settles until the window expires.
   - Fee-on-transfer and rebasing tokens must never be enabled: receipts and events would overstate what the charity received (finding F3). Re-review USDT if its transfer fee is ever switched on.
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
| `timestamp`: 24h cap window | `DonationV3._checkTokenCaps` | Intentional: the cap uses a fixed 24h window; miner drift of seconds is immaterial to a cumulative principal cap. Suppressed with `// slither-disable-next-line timestamp`. |
| `low-level-calls` — native value transfers | `DonationV3._donateNative` | Intentional: ETH/AVAX/POL cannot be sent via `SafeERC20`; both `call{value:}` return values are checked with `require`. Suppressed with `// slither-disable-next-line low-level-calls`. |
| `timestamp` notices on constructor / `setTokenConfigs` | `DonationV3` | False positive from the old post-write `assert` checks; those checks were removed (config writes are validated in `_setTokenConfig`). |

---

## 4. Verification & Test Suite

- **Unit & Invariant Tests:** `test/DonationV3.test.js` covers:
  - Non-upgradeability surface check (`upgradeToAndCall`, `initialize`, `proxiableUUID` absent).
  - Constructor initialization, `platformFeeRate == 50` invariant check, per-token `minDonation` exposed and tested, and deferred set-once `CharityRegistry` wiring.
  - `causeId` event-shape freeze guard (canonical `DonationProcessed` signature, topic0 hash, and indexed topic positions), indexed `causeId` log filtering, 0.5% fee parity between designated and unrestricted donations, `TaxReceipt.causeId` storage, and `causeId` emission across all ERC20 (`processDonation`, `processDonationWithPercentageTip`, `processDonationWithSuggestedTip`) and native (`donateNative`) paths plus all backwards-compatible `bytes32(0)` overloads.
  - Standalone `CharityRegistry` consumption and multi-instance registry sharing without re-registering charities.
  - Deny-by-default token allowlist, Stage-1 per-tx cap (`500` units), 24h-window daily cap (`2,500` units), per-token gross minimum (incl. a 6-decimal `100e6` == $100 settlement and below-minimum revert), window expiry reset, batch config updates, and pause/unpause controls.
- **Deploy-config Tests:** `test/Stage1TokenConfig.test.js` verifies the Stage-1 resolver, the `MOCK` resolution, the "refuse to deploy unconfigured chain" guard, and the per-chain cap values used by `deploy-universal.cjs`.
- **Registry Tests:** `test/CharityRegistry.test.js` verifies standalone registry deployment, registration, batch migration, status updates, and ownership transfer.
- **MVP-SEC-04 Governance & Hold Tests:** `test/MvpSec04Governance.test.js` verifies the Option A roles (`DonationV3` and `CharityRegistry` owned by the 72h `TimelockController`; the hardware-wallet admin key is the `DonationV3` pauser), the 72h delay on fee, treasury, cap and pauser changes, immediate `pause()`/`unpause()` across all ERC20 and native donation paths, non-owner rejection, un-waivable 72h registry-change hold on wallet rotation, cancel-and-freeze via `TimelockController.cancel`, and timelocked `CharityRegistry.transferOwnership`.
- **Registry Separation Tests (`MVP-SEC-05`):** `test/MvpSec05RegistrySeparation.test.js` verifies multi-charity routing across two distinct `DonationV3` instances pointing at the same `CharityRegistry` with zero re-entry (ERC20 and native), sole admin-key write access gated through the 72h `TimelockController`, and simultaneous deactivation propagation across both donation instances.

---

## 5. Governance Decision & IRP §11 Cross-Check (`MVP-SEC-04` / `MVP-CHR-07`)

### Decision — Registry-Change Hold & Emergency Pause (Recorded 2026-12-06)
1. **72-Hour Registry-Change Hold (Hybrid On-Chain Timelock + Backend Re-Proof):**
   - `CharityRegistry` remains owned by the 72-hour `TimelockController` (`FUND_HOLDING_DELAY = 259200s`), with the Option A hardware-wallet admin key holding `PROPOSER_ROLE`, `EXECUTOR_ROLE`, and `CANCELLER_ROLE`.
   - After the backend records charity re-proof as complete (Payout Change and Wallet Attribution Policy Articles II–IV), the admin key schedules the atomic registry update via `scheduleBatch` (`registerCharity(newWallet)` + `updateCharityStatus(oldWallet, false)`), starting the un-waivable 72h on-chain countdown and emitting `CallScheduled`.
   - During the 72h window, the existing wallet remains active and continues receiving donations. If any Notice Recipient triggers cancel-and-freeze (Policy Art. V §4), the admin key calls `timelock.cancel(opId)` (`CANCELLER_ROLE`), permanently aborting the pending rotation.
   - After 72h elapses without cancellation, the admin key executes `executeBatch`, atomically activating the new wallet and deactivating the old wallet.
2. **Timelock Ownership with a Separate Pauser on `DonationV3` (Instant Pause/Unpause; revised 2026-12-28):**
   - `scripts/deploy-universal.cjs` and `scripts/deploy-v2.cjs` deploy `DonationV3` with `initialOwner = timelocks.fundHolding72h` and `initialPauser = adminAddress` (`ADMIN_ADDRESS || MULTISIG_ADDRESS || deployer.address`), and assert both post-deploy, while asserting `charityRegistry.owner() === timelocks.fundHolding72h`.
   - This allows the hardware-wallet admin key to execute `DonationV3.pause()` and `unpause()` immediately during an incident (IRP §5.5). It replaces the 2026-12-06 decision to make the admin key the direct owner, which also let that key change the fee, treasury and caps with no delay (finding F6).
   - The timelock can replace the pauser with `setPauser`. If the pauser key is lost while the contract is paused, resuming donations takes 72 hours.
3. **Documented Emergency Suspension Trade-Off:**
   - `CharityRegistry.sol` has a single `Ownable` owner and **no separate non-timelocked suspension role**. Because `CharityRegistry` is owned by the 72h timelock, `updateCharityStatus(charity, false)` is also subject to the 72h delay.
   - To preserve the V2 contract freeze without adding a new Solidity role, immediate per-charity containment relies on disabling the charity route in the frontend/backend (and, for severe incidents, calling `DonationV3.pause()` immediately) while `updateCharityStatus(charity, false)` executes through the 72h timelock.

### IRP §11 (Admin Key Custody) Cross-Check
- **Current IRP state (`Files/IncidentResponsePlan.docx`, v0.1 draft):** Contains Sections 1–10 and Appendices A–C; **Section 11 (Admin Key Custody) has not yet been authored** (§1 notes the draft is the incident half of the planned Admin Key and Incident Response Policy under `MVP-SEC-04`).
- **Contract-side items verified for IRP & Payout Policy:**
  - *IRP §5.5 `[VERIFY:]` (can `CharityRegistry` admin be transferred?):* **Yes** — `CharityRegistry` inherits `Ownable.transferOwnership` and ownership transfer through the 72h timelock is tested in `test/MvpSec04Governance.test.js`. If the admin key itself is compromised (so the attacker could race or cancel timelock ops), deploy a fresh `CharityRegistry` + `DonationV3` under a new admin key per IRP §5.5.
  - *Payout Policy Art. VII §3 `[VERIFY:]` (on-chain vs backend hold):* Resolved as **hybrid on-chain 72h `TimelockController` + backend re-proof workflow** above.
  - *IRP §9 / Payout Policy Art. VII §4 (on-chain alert surface):* Monitor `Paused`, `Unpaused`, `PauserUpdated`, `TreasuryUpdated`, `PlatformFeeRateUpdated`, `TokenConfigUpdated`, `OwnershipTransferred` on `DonationV3`; `CallScheduled`, `CallExecuted`, `Cancelled` on `TimelockController`; and `CharityRegistered`, `CharityStatusUpdated`, `OwnershipTransferred` on `CharityRegistry`.
- **Open operational items to close in IRP §11 before launch (non-contract):**
  - Document hardware-wallet model, seed-phrase backup split/storage locations, and physical custody check frequency (IRP §9 `[DECISION:]`).
  - Resolve whether the backup Technical Responder gets standing pause access or sealed break-glass custody (IRP §2 `[DECISION:]`).
  - Wire live alerting on the on-chain events listed above and confirm exact-amount ERC20 approvals in QA (`DonationForm.tsx` / `useDonation.ts`).

---

## Registry Separation Confirmation & Testnet Proof (`MVP-SEC-05`)

1. **Audit Scope Inclusion:** `contracts/CharityRegistry.sol` (113 lines, single `Ownable` inheritance, non-upgradeable, no external calls) is explicitly included in the frozen external audit scope in §2 alongside `contracts/DonationV3.sol` and `contracts/GiveTimelockController.sol`.
2. **Governance Reconciliation ("Writable Only by the Admin Key" vs Timelock-Owned):** Consistent with the `MVP-SEC-04` / `MVP-CHR-07` governance decision, `CharityRegistry` is owned by the 72-hour `GiveTimelockController` (`259200s` delay), where the Option A hardware-wallet admin key is the sole `PROPOSER_ROLE`, `EXECUTOR_ROLE`, and `CANCELLER_ROLE` (and `TIMELOCK_ADMIN_ROLE` is self-administered by the timelock, `admin = address(0)`). No other key can write to `CharityRegistry`, and direct EOA calls (including from the admin key) revert with `OwnableUnauthorizedAccount` so every charity addition or wallet rotation passes through the un-waivable 72-hour hold.
3. **Base Sepolia Testnet Proof (2026-12-06):** Reproducible via `scripts/prove-registry-separation-testnet.cjs` and recorded in `deployments/mvp-sec-05-baseSepolia-proof.json` (Base Sepolia, chainId `84532`, blocks `68331639–68331750`):
   - `TimelockController (72h)`: `0xE8c8097310B174Ff2cA2D821975A650C59321804`
   - `CharityRegistry`: `0xCF03310083b258e75D18753b2E7163533F1a1163` (3 charities registered once in batch tx `0x7fbe61324367962c47427d6ab0bd1cf8af4a009b87ebc5a882be3abf248f841c`; ownership transferred to 72h timelock in tx `0x3cb76a6c65b0069ad13658038c1af28a537f8c2f1d3b86a99e2be99242d23534`)
   - `DonationV3` Instance #1: `0x7C46318928A223242a6569B074A3e5866A952649` (routed ERC20 donations to all 3 charities + native ETH donation)
   - `DonationV3` Instance #2: `0x227A261007508563bC6dD4dC737563D381422f9e` (distinct deployment pointing at the same `CharityRegistry`; routed ERC20 donations to all 3 charities + native ETH donation with **0 registry writes/events** after lock at block `68331658`, exact 0.5% fee / 99.5% net conservation, and `CharityNotRegistered` revert on unregistered addresses).
