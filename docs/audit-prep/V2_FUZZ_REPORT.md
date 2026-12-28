# GIV-1045 · V2 fuzz / invariant report (ac-2)

> **Status: complete.** The long campaign passed on the original contracts and again on the fixed ones (§4), and every finding is fixed or accepted by the owner (§6).
>
> Rodrigo decided the findings on 2026-12-28: **fix F2, F6 and O1; accept the rest** (F1, F3, F4, F5, O2 to O5, S1, S2). The fixes change `DonationV3.sol` and `CharityRegistry.sol`, so the six testnet deployments in `deployments/v2/` are the previous version and need redeploying.

Targets: `contracts/DonationV3.sol` (primary) and `contracts/CharityRegistry.sol`, with the real OpenZeppelin `TimelockController` (`GiveTimelockController.sol`) as owner of both in the governance tests, and a separate pauser. §2 to §7 describe the fixed contracts @ `5624ae1`. The first campaign ran on `main` @ `5c973ea`, whose V2 contracts are identical to `fdc7fe1`.

## 1. Tooling and why

| Tool | Version | Role |
|---|---|---|
| **Foundry `forge`** | **1.10.1** (commit `7c15a1dd`), release tarball `foundry_v1.10.1_linux_amd64.tar.gz`, SHA-256 `577ba554…5ad06bc` verified against the published `.sha256` and the GitHub asset digest. CI uses the same version via `foundry-rs/foundry-toolchain` pinned by commit. | **Primary.** Stateful invariant campaign plus stateless fuzz tests (`test-foundry/`) |
| solc | 0.8.22, optimizer 200, evm `paris` (same as Hardhat) | |
| OpenZeppelin | 5.4.0 via `node_modules` remappings | |
| forge-std | **not used** | Adding it as a git submodule was refused by the session's permission system. The harness declares the few cheatcodes it needs (`test-foundry/base/Base.sol`); Foundry's runner discovers `invariant_*`, `targetContracts()` and `targetSelectors()` by ABI. |
| Hardhat + fast-check | 2.29.2 / 4.11.0 | **Supplementary only, NOT ac-2 evidence.** Model-based sequences (`props/`), kept as a cross-check. |

**Choice:** option (a), Foundry invariant tests. `foundry.toml` reuses the `node_modules` remappings. Tests live in `test-foundry/`, which `npm test` (`hardhat test test/*.js`) never loads. Echidna/Medusa were not needed. Timeline: the first attempt to download Foundry (unpinned, unverified) was refused by the sandbox, and fast-check was built as an interim fallback. Foundry was then installed from the pinned, checksum-verified tarball, and the primary harness was written for it.

## 2. Harness design

`test-foundry/handlers/DonationHandler.sol` is the only fuzz target of `DonationV3Invariants`. Every handler call is **first predicted by a reference model** of DonationV3/CharityRegistry (`docs/V2_AUDIT_SCOPE.md` §3): either success, or the **exact revert bytes** (custom error with arguments, `Error(string)` or `Panic(0x11)`). The call is then made from the right actor via `vm.prank`, and any mismatch is recorded under a property label. The handler never reverts, so `fail_on_revert = false` loses nothing.

- **Actors:** owner (stand-in for the 72h timelock), 2 pausers (one current at a time), 3 donors (one under-funded), 2 treasuries, an outsider, plus charities that are registered-active, deactivated, never registered, and `address(0)`.
- **Assets:** 18-dp ERC20, 6-dp ERC20 (USDC-like, `minDonation = 1e6`), native (`address(0)`), and a never-configured ERC20 (deny-by-default).
- **Actions:** ERC20 donations through all six entry points (explicit, percentage and suggested tip, each with and without `causeId`); native donations through both overloads; bursts of near-cap donations; time warps (fixed picks around 24h, random up to 3 days, and exact window edges ±3 s); pause/unpause; `setTokenConfig`/`setTokenConfigs` (valid and invalid, batch, length mismatch); `updatePlatformFeeRate` (0 … 2²⁵⁶−1); `updateTreasury`; registry register/batch/status; non-owner ownership/registry/fee attempts; owner attempts to re-point the registry; pauser replacement; owner attempts to renounce ownership.
- **Amounts:** derived from live model state (0, 1, min−1, min, random, perTx, perTx+1, the exact remaining daily allowance (and +1), 2×perTx, 2²⁵⁶−1). Tips: none, small, equal to the amount, large, near-max (overflow), above balance. The campaign starts at a realistic timestamp (1,796,000,000).

### Property table

| # | Property (task wording) | How it is encoded | Local short run | CI long run |
|---|---|---|---|---|
| P1 | Conservation: `netToCharity + totalToTreasury == charityAmount + platformTip` (ERC20), `== msg.value` (native); contract holds zero of the donated asset | Per successful call: observed balance deltas of charity, treasury and donor must equal the model's net/fee+tip/gross, and their sum must equal gross; `DonationProcessed` amounts and the stored `TaxReceipt` must match. Invariant: DonationV3 balance of every token and native = 0; `totalReceived` = model. | PASS | PASS |
| P2 | Fee is 50 bps, never above `MAX_FEE_RATE` | Invariant: `platformFeeRate ≤ 500`; `== 50` unless the owner changed it; equals the model. Per call: net = amount − amount·50/10⁴ while the rate is 50. Governance fuzz: fee changes only via the timelock, never before 72h, never above 500. **See O4:** the owner can legitimately set 0…500. | PASS | PASS |
| P3 | Deny by default (incl. `address(0)`) | Any donation with a disabled/unconfigured token must revert `TokenNotAllowed(token)`; a success is labelled P3. The owner can disable any token including native, and enable the never-configured token. | PASS | PASS |
| P4 | No donation exceeds `perTxCap`; cumulative principal per 24h ≤ `dailyCap`; minimum checked on gross | Model replicates `_checkTokenCaps` exactly (gross amount, window reset, error arguments). Invariant: on-chain `tokenConfigs` (incl. `dailyWindowStart`, `dailyVolume`) = model, enabled configs valid, and volume ≤ cap after every successful donation. **Encoded in the documented fixed-window form.** The strict "any sliding 24h window" form fails (F1, §6). | PASS (fixed-window form) | PASS (fixed-window form) |
| P5 | Only a registered, active charity receives funds, at the registered wallet | Success to an unregistered/deactivated/zero charity is labelled P5; event `charity` topic and receipt beneficiary are checked; registry state = model; `walletAddress == identity`; active ⇒ registered. | PASS | PASS |
| P6 | Paused ⇒ no donations; only the owner (timelock) configures; only the pauser pauses; no other path | Success while paused → P6; every admin call from a non-owner must revert `OwnableUnauthorizedAccount(caller)`, and every pause or unpause by anyone but the pauser `NotPauser(caller)`; owner, pauser, paused, treasury and registry pointer = model. `Governance.t.sol` fuzzes **every** non-donation state-changing function of both contracts with random callers and arguments, with the real 72h `TimelockController` as owner (its own proposer is also rejected). | PASS | PASS |
| P7 | `causeId` emitted; backward-compatible overloads emit `bytes32(0)` | Indexed topic 3 of `DonationProcessed` and the stored receipt `causeId` must equal the input (explicit) or `0` (overload). | PASS | PASS |
| P8 | Adversarial tokens via mocks | `DonationV3.adversarial.t.sol`, see §5. | PASS (states documented) | PASS (states documented) |
| MODEL | Every call's exact outcome | Success/revert and exact revert bytes equal the model's prediction. | PASS | PASS |
| R1–R5 | CharityRegistry: active ⇒ registered; wallet = key; registration permanent; owner-only; exact outcomes and events | `CharityRegistry.invariants.t.sol` with its own handler and model (pool of 6 + `address(0)`, duplicates in batches, 25% non-owner callers). | PASS | PASS |
| — | No upgrade surface | Runtime bytecode of both contracts contains no `DELEGATECALL`/`CALLCODE`/`SELFDESTRUCT`; upgrade selectors do not answer. | PASS | PASS |

## 3. Local short campaign (proves it compiles, runs and can fail)

`npm run test:fuzz` (`forge test`, default profile): 4 suites, **15/15 passed** on the fixed contracts (12/12 on the original ones). Log: `fuzz-runs/local-short-foundry.log`.

| Parameter | Value |
|---|---|
| forge | 1.10.1 |
| Invariant runs × depth | 32 × 64 (2,048 handler calls per invariant contract) |
| Stateless fuzz runs | 256 per test |
| Seed | `0x4749562d31303435` ("GIV-1045") |

## 4. Long campaign (CI)

Workflow: `.github/workflows/v2-fuzz-campaign.yml`, profile `campaign`, one job per seed. Each invariant contract gets 5,000 × 256 = 1.28M calls per seed, so 5.12M over the four seeds.

| Run | Commit | forge | Runs × depth | Fuzz runs | Seeds | Result |
|---|---|---|---|---|---|---|
| [52219757193](https://github.com/GiveProtocolFoundation/give-protocol-contracts/actions/runs/52219757193) | `5c973ea` (original contracts) | 1.10.1 | 5,000 × 256 | 20,000 | `0x4749562d31303435`, `0x1`, `0x2a`, `0xdecafbad` | **PASS**, 12/12 tests on every seed |
| [52220475124](https://github.com/GiveProtocolFoundation/give-protocol-contracts/actions/runs/52220475124) | `5624ae1` (fixed contracts) | 1.10.1 | 5,000 × 256 | 20,000 | same four | **PASS**, 15/15 tests on every seed |

GitHub deletes the uploaded artifacts after 90 days, so the result lines of every job are kept in `fuzz-runs/ci-campaign-52219757193.log` and `fuzz-runs/ci-campaign-52220475124.log`.

## 5. P8 adversarial tokens and receivers: observed behaviour

| Case | DonationV3 does | Intended / documented? |
|---|---|---|
| Token re-enters from `transferFrom` (donation, native donation, `setTokenConfig`, `updateTreasury`) | Inner call **reverts** (`ReentrancyGuardReentrantCall` for donation entry points, `OwnableUnauthorizedAccount(token)` for admin); outer donation settles exactly once | Yes (§3.6 `nonReentrant`, CEI) |
| Native charity contract re-enters on receive | Inner **reverts** `ReentrancyGuardReentrantCall`; single settlement | Yes |
| Fee-on-transfer token (1% burn) | **Accepted.** Charity and treasury receive ~1% less than recorded; `totalReceived`, `DonationProcessed` and `TaxReceipt` overstate what was actually received. No dust stays in the contract. | **Not documented**, see F3 |
| `transferFrom` returns `false` | **Reverts** `SafeERC20FailedOperation(token)`; no state change | Yes (SafeERC20) |
| USDT-style, no return value | **Accepted**, conservation exact | Yes (SafeERC20) |
| Native charity rejects value | **Reverts** "Transfer to charity failed" | Yes |
| Native treasury rejects value | **Reverts** "Transfer to treasury failed" on every native donation with fee or tip > 0, until the owner repoints the treasury | Not documented, see F4 |
| Direct native transfer to DonationV3 | **Reverts** (no `receive`/`fallback`) | Yes |

## 6. Findings and decisions

Rodrigo (project owner) decided every item on 2026-12-28.

| ID | Severity | Finding | Decision | What was done / what must be observed |
|---|---|---|---|---|
| **F1** | Medium | The daily cap uses a **fixed 24h window** that opens at the first donation after the previous one expires, so up to about 2x `dailyCap` can settle across a boundary (reproduced: 4,500 units in 9 s against a 2,500 cap). The docs and NatSpec promised a rolling 24h cap. | **Accepted** | Wording corrected in the NatSpec and `V2_AUDIT_SCOPE.md` §3. The strict tests stay in `test-foundry/findings/DailyCap.findings.t.sol` and fail by design. |
| **F2** | Low to Medium | Any owner re-config of a token zeroed `dailyVolume` and granted a fresh `dailyCap` mid-window. | **Fixed** | `_setTokenConfig` keeps `dailyWindowStart` and `dailyVolume`. Regression: `test_F2_reconfigKeepsDailyVolume`, the campaign model, mutant M13. |
| **F3** | Low | Fee-on-transfer and deflationary tokens are accepted, and receipts then overstate what the charity received. | **Accepted** | Such tokens must never be allowlisted; re-review USDT if its fee is switched on (`V2_AUDIT_SCOPE.md` §3). Evidence: `testFuzz_P8c_*`. |
| **F4** | Informational | A treasury that rejects native value blocks native donations with a fee or tip. | **Accepted** | The treasury must be a wallet or Safe that accepts native value. Recovery through `updateTreasury` takes 72h again now that the timelock owns `DonationV3`. Evidence: `testFuzz_P8f_*`. |
| **F5** | Medium | `dailyCap` is one allowance per token per chain for all donors. A registered charity that donates to itself gets 99.5% back, so blocking a token for everyone costs 0.5% of the cap ($12.50 at the $2,500 reference cap). Five ordinary $500 donations have the same effect. No funds are at risk. | **Accepted** | Set launch caps for expected daily volume, monitor `ExceedsDailyCap` reverts, deactivate an abusive charity. Demonstrated in `test-foundry/findings/SharedCap.findings.t.sol`, which fails by design. |
| **F6** | Medium | Since PR #47 the admin key owned `DonationV3` directly, so the fee (up to 5%), treasury, caps and ownership could change with no delay, not only pause. | **Fixed** | The 72h timelock owns `DonationV3`; the admin key is only its `pauser`. Regression: `test_F6_adminKeyOnlyPausesInstantly`, `test/MvpSec04Governance.test.js`, mutants M14 and M15. |
| **O1** | Low | `renounceOwnership()` could permanently freeze configuration and the registry. | **Fixed** | It always reverts with `RenounceDisabled` on both contracts. Regression: `test_O1_renounceDisabled`, mutants M16 and M17. |
| **O2** | Informational | `_setTokenConfig` does not check `minDonation ≤ perTxCap`, so a token no donation can satisfy can be enabled. | **Accepted** | `v2TestnetTokenConfigFor` checks the bounds before deploying to testnets; mainnet configs need the same check. |
| **O3** | Informational | The `DonationProcessed` parameters named `charityAmount` and `platformTip` carry the net amount and fee plus tip. | **Accepted** | Indexers must use the documented meaning (`V2_AUDIT_SCOPE.md` §3.5). |
| **O4** | Informational | The fee is 50 bps only until governance changes it (0 to 500). | **Accepted** | Matches the documented design. |
| **O5** | Informational | `totalReceived` and `donations` add raw units of tokens with different decimals. Nothing in the contract reads them. | **Accepted** | Use `DonationProcessed` amounts per token, never these totals. |
| **S1, S2** | Low / Info | Slither `timestamp` and `low-level-calls` on `DonationV3`. | **Accepted** | `SLITHER_V2.md`. |

No finding is a conservation, deny-by-default, reentrancy or charity-routing failure: P1, P3, P5, P6 and P7 hold in every run and are killed by every relevant mutant.

## 7. Mutation check (properties can fail)

`npm run test:fuzz:mutation` (`test-foundry/mutation/run_mutations.py`) copies the repo into a temporary directory **outside** the repository, applies exactly one mutation, runs the Foundry suite (default profile, 32 × 64, fuzz 256, seed `0x4749562d31303435`), records the failing tests, and deletes the copy. It refuses to run if `contracts/` is dirty and asserts it is unchanged afterwards. Raw results: `fuzz-runs/mutation-check.json`.

| Mutant | Mutation | Result | Caught by (primary) |
|---|---|---|---|
| M1 | ERC20 fee divides by 1000 (10× fee) | KILLED | P1, MODEL, P8a/c/e |
| M2 | per-tx cap check removed | KILLED | P4, MODEL |
| M3 | `!cfg.enabled` gate removed (min==0 guard kept) | KILLED | **P3**, P4, MODEL |
| M3b | enabled gate and min==0 guard removed | KILLED | **P3**, P4, MODEL |
| M4 | window reset `>=` → `>` (off-by-one) | KILLED | **P4**, MODEL |
| M5 | minimum `<` → `<=` (off-by-one) | KILLED | MODEL, P8 |
| M6 | native path drops tip from treasury transfer | KILLED | **P1** (residual balance) |
| M7 | `whenNotPaused` removed from `donateNative(…,bytes32)` | KILLED | **P6**, MODEL |
| M8 | explicit-cause `processDonation` passes `bytes32(0)` | KILLED | **P7** |
| M9 | active-charity check removed | KILLED | **P5**, MODEL |
| M10 | `onlyOwner` removed from `setTokenConfig` | KILLED | **P6**, P3, governance fuzz |
| M11 | `onlyOwner` removed from `CharityRegistry.updateCharityStatus` | KILLED | **R1–R5**, governance fuzz |
| M12 | `MAX_FEE_RATE` bound removed | KILLED | **P2**, timelock fee fuzz |
| M13 | token re-config resets the daily window (F2 back) | KILLED | **P4**, MODEL, F2 regression |
| M14 | `onlyPauser` removed from `pause` | KILLED | **P6**, MODEL, governance fuzz |
| M15 | `onlyOwner` removed from `setPauser` | KILLED | **P6**, MODEL, governance fuzz |
| M16 | `DonationV3.renounceOwnership` works again (O1 back) | KILLED | **P6**, O1 regression |
| M17 | `CharityRegistry.renounceOwnership` works again (O1 back) | KILLED | **P6**, O1 regression |

18/18 mutants killed. The tree was never mutated (`git status contracts/` was clean before and after).

## 8. Not covered

- Real USDC/USDT/bridged tokens (proxies, blocklists, pausing, upgradeable fee switches); behaviour is inferred from mocks only.
- Fork or mainnet state, cross-chain deployments, the `deploy-universal.cjs` path (covered by `test/Stage1TokenConfig.test.js`, not fuzzed).
- Timelock internals beyond schedule/execute/delay (roles, cancel, batch ops, admin renunciation).
- MEV/front-running, gas griefing, block-gas-limit concerns, tokens with hooks beyond the reentrancy mock (ERC-777), rebasing tokens, tokens with > 18 decimals.
- Value force-fed via `SELFDESTRUCT` (would make `address(this).balance > 0`, but DonationV3 never reads its own balance).
- Legacy/sibling contracts (`DurationDonation`, `PortfolioFunds`, …): out of the V2 audit scope.
- No bytecode-coverage measurement (`forge coverage`) of the campaign.

## 9. How to rerun

```bash
npm ci
# Foundry 1.10.1 on PATH (CI: foundry-rs/foundry-toolchain pinned by commit)
npm run test:fuzz                 # short local campaign, must pass
npm run test:fuzz:findings        # accepted findings F1/F5: EXPECTED to fail
npm run test:fuzz:mutation        # mutation check (scratch copies outside the repo)
FOUNDRY_PROFILE=campaign FOUNDRY_INVARIANT_RUNS=5000 FOUNDRY_INVARIANT_DEPTH=256 forge test --fuzz-seed 0x1   # long, = CI
npm run test:props                # supplementary fast-check suite (not ac-2 evidence)
npm test                          # Hardhat unit tests (380)
```
