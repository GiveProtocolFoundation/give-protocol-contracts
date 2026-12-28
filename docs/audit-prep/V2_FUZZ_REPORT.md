# GIV-1045 · V2 fuzz / invariant report (ac-2)

> **Status: ac-2 OPEN. The long campaign is pending.** The harness compiles and runs, and a short local campaign passes. The mutation check shows that every property can fail. The long campaign runs in CI (`.github/workflows/v2-fuzz-campaign.yml`, `workflow_dispatch`) and **has not been run yet**. ac-2 can only be closed once that run is cited in the table in §4.
>
> **Open findings need an owner decision (ac-3):** F1 to F6 and observations O1 to O5. See §6. No contract was changed.
>
> **Ownership has changed since the first version of this report.** PR #47 made the admin key the direct owner of `DonationV3`, so that `pause()` works at once. Only `CharityRegistry` is still owned by the 72h timelock. F2, F4 and O1 were first assessed as if a 72h delay applied to `DonationV3`. They have been reassessed below, and F6 covers the change itself.

Targets: `contracts/DonationV3.sol` (primary) and `contracts/CharityRegistry.sol`, with the real OpenZeppelin `TimelockController` (`GiveTimelockController.sol`) as owner in the governance tests. In the current deployments the timelock owns only `CharityRegistry`; the admin key owns `DonationV3` (see F6). The non-owner access tests hold for either owner. `testFuzz_P2_feeOnlyViaTimelock` describes a timelock-owned `DonationV3`, which is not what is deployed. The code is `origin/main` @ `fdc7fe1`, frozen for the external audit (GIV-1036).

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

- **Actors:** owner (stand-in for the 72h timelock), 3 donors (one under-funded), 2 treasuries, an outsider, plus charities that are registered-active, deactivated, never registered, and `address(0)`.
- **Assets:** 18-dp ERC20, 6-dp ERC20 (USDC-like, `minDonation = 1e6`), native (`address(0)`), and a never-configured ERC20 (deny-by-default).
- **Actions:** ERC20 donations through all six entry points (explicit, percentage and suggested tip, each with and without `causeId`); native donations through both overloads; bursts of near-cap donations; time warps (fixed picks around 24h, random up to 3 days, and exact window edges ±3 s); pause/unpause; `setTokenConfig`/`setTokenConfigs` (valid and invalid, batch, length mismatch); `updatePlatformFeeRate` (0 … 2²⁵⁶−1); `updateTreasury`; registry register/batch/status; non-owner ownership/registry/fee attempts; owner attempts to re-point the registry.
- **Amounts:** derived from live model state (0, 1, min−1, min, random, perTx, perTx+1, the exact remaining daily allowance (and +1), 2×perTx, 2²⁵⁶−1). Tips: none, small, equal to the amount, large, near-max (overflow), above balance. The campaign starts at a realistic timestamp (1,796,000,000).

### Property table

| # | Property (task wording) | How it is encoded | Local short run | CI long run |
|---|---|---|---|---|
| P1 | Conservation: `netToCharity + totalToTreasury == charityAmount + platformTip` (ERC20), `== msg.value` (native); contract holds zero of the donated asset | Per successful call: observed balance deltas of charity, treasury and donor must equal the model's net/fee+tip/gross, and their sum must equal gross; `DonationProcessed` amounts and the stored `TaxReceipt` must match. Invariant: DonationV3 balance of every token and native = 0; `totalReceived` = model. | PASS | pending |
| P2 | Fee is 50 bps, never above `MAX_FEE_RATE` | Invariant: `platformFeeRate ≤ 500`; `== 50` unless the owner changed it; equals the model. Per call: net = amount − amount·50/10⁴ while the rate is 50. Governance fuzz: fee changes only via the timelock, never before 72h, never above 500. **See O4:** the owner can legitimately set 0…500. | PASS | pending |
| P3 | Deny by default (incl. `address(0)`) | Any donation with a disabled/unconfigured token must revert `TokenNotAllowed(token)`; a success is labelled P3. The owner can disable any token including native, and enable the never-configured token. | PASS | pending |
| P4 | No donation exceeds `perTxCap`; cumulative principal per 24h ≤ `dailyCap`; minimum checked on gross | Model replicates `_checkTokenCaps` exactly (gross amount, window reset, error arguments). Invariant: on-chain `tokenConfigs` (incl. `dailyWindowStart`, `dailyVolume`) = model, `dailyVolume ≤ dailyCap`, enabled configs valid. **Encoded in the documented fixed-bucket form.** The strict "any sliding 24h window" form fails (F1/F2, §6). | PASS (bucket form) | pending |
| P5 | Only a registered, active charity receives funds, at the registered wallet | Success to an unregistered/deactivated/zero charity is labelled P5; event `charity` topic and receipt beneficiary are checked; registry state = model; `walletAddress == identity`; active ⇒ registered. | PASS | pending |
| P6 | Paused ⇒ no donations; only the owner (timelock) configures; no non-owner path | Success while paused → P6; every admin call from a non-owner must revert `OwnableUnauthorizedAccount(caller)`; owner, paused, treasury and registry pointer = model. `Governance.t.sol` fuzzes **every** non-donation state-changing function of both contracts with random callers and arguments, with the real 72h `TimelockController` as owner (its own proposer is also rejected). | PASS | pending |
| P7 | `causeId` emitted; backward-compatible overloads emit `bytes32(0)` | Indexed topic 3 of `DonationProcessed` and the stored receipt `causeId` must equal the input (explicit) or `0` (overload). | PASS | pending |
| P8 | Adversarial tokens via mocks | `DonationV3.adversarial.t.sol`, see §5. | PASS (states documented) | pending |
| MODEL | Every call's exact outcome | Success/revert and exact revert bytes equal the model's prediction. | PASS | pending |
| R1–R5 | CharityRegistry: active ⇒ registered; wallet = key; registration permanent; owner-only; exact outcomes and events | `CharityRegistry.invariants.t.sol` with its own handler and model (pool of 6 + `address(0)`, duplicates in batches, 25% non-owner callers). | PASS | pending |
| — | No upgrade surface | Runtime bytecode of both contracts contains no `DELEGATECALL`/`CALLCODE`/`SELFDESTRUCT`; upgrade selectors do not answer. | PASS | pending |

## 3. Local short campaign (proves it compiles, runs and can fail)

`npm run test:fuzz` (`forge test`, default profile): 4 suites, **12/12 passed**. Log: `fuzz-runs/local-short-foundry.log`.

| Parameter | Value |
|---|---|
| forge | 1.10.1 |
| Invariant runs × depth | 32 × 64 (2,048 handler calls per invariant contract) |
| Stateless fuzz runs | 256 per test |
| Seed | `0x4749562d31303435` ("GIV-1045") |

Local throughput is about 3,500 handler calls/s. This is a smoke-level campaign by design.

## 4. Long campaign (CI): PENDING

Trigger **Actions → "V2 Fuzz Campaign (GIV-1045)" → Run workflow**. Defaults:

| Parameter | Default |
|---|---|
| Profile | `campaign` |
| Invariant runs × depth | 5,000 × 256 (1.28M calls per invariant contract, per seed) |
| Stateless fuzz runs | 20,000 per test |
| Seeds (one job each) | `0x4749562d31303435, 0x1, 0x2a, 0xdecafbad` |
| Artifacts | `v2-fuzz-campaign-seed-<seed>` (log, `run-metadata.json` with run URL/commit/seed/params, forge version, `foundry.toml`), `v2-fuzz-open-findings` (F1/F2 counterexamples) |

| Run URL | Commit | forge | Runs × depth | Fuzz runs | Seeds | Result |
|---|---|---|---|---|---|---|
| _not yet run_ | | | | | | |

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

## 6. Findings and proposed dispositions (owner decides; none accepted here)

Accepting risk is the project owner's decision. Each item below is marked **OPEN** until it is fixed (contract change, which means re-audit of DonationV3) or explicitly accepted.

| ID | Severity (proposed) | Finding | Evidence | Real bug or property too strict? | Options |
|---|---|---|---|---|---|
| **F1** | Medium | The "rolling 24h" daily cap is a **fixed bucket** that opens at the first donation after the previous one expires. Up to ~2× `dailyCap` can settle within seconds across a bucket boundary (reproduced: **4,500 units in 9 s against a 2,500 cap**). The Stage-1 intent of "$2,500 / 24h" is therefore $5,000 in any sliding 24h. | `test-foundry/findings/DailyCap.findings.t.sol::test_FINDING_F1_*` (fails); `invariant_FINDING_strictSlidingWindow` fails and shrinks to 6 calls; also found by the supplementary fast-check suite (7 steps). | The implementation matches the mechanics in `V2_AUDIT_SCOPE.md` §3 (reset when `now ≥ start + 24h`), but the words "rolling 24-hour" in §1/§3, the NatSpec and the task's property 4 promise a sliding window. **A real discrepancy between spec and implementation.** | (a) accept and reword docs and NatSpec to "fixed 24h bucket, worst case 2× in any sliding 24h"; (b) change the contract (e.g. two-bucket or decaying window), which means re-audit |
| **F2** | Low–Medium | `_setTokenConfig` always writes `dailyWindowStart = 0`, `dailyVolume = 0`. **Any** owner (timelock) re-config of a token, including identical parameters or an unrelated `setTokenConfigs` batch entry, grants a fresh `dailyCap` mid-window. | `test_FINDING_F2_reconfigResetsDailyVolume` (fails) | Owner-only, so not exploitable by donors. **No 72h delay applies** (F6): the admin key can reset the window at any time. Undocumented side effect. | (a) accept and document in the runbook ("re-config resets the window"); (b) preserve volume/window on update, which means re-audit |
| **F3** | Low | Fee-on-transfer/deflationary tokens are accepted and the accounting overstates received amounts (receipts are tax-relevant). | `testFuzz_P8c_*` | Mitigated by deny-by-default: only owner-allowlisted tokens can be used. USDT has a dormant fee switch. | Accept with an allowlist policy ("never enable fee-on-transfer/rebasing tokens; re-review USDT if its fee is activated") documented in `V2_AUDIT_SCOPE.md` |
| **F4** | Informational | A treasury that rejects native value blocks all native donations with fee or tip > 0 (governance misconfiguration DoS). | `testFuzz_P8f_*` | Owner-controlled; recoverable at once via `updateTreasury`, because the admin key owns `DonationV3` directly. | Accept and note in the runbook (treasury must be an EOA/Safe that accepts native value) |
| **F5** | Medium | `dailyCap` is one shared allowance per token per chain, for all donors together. Anyone can use it up. A **registered charity that donates to itself gets 99.5% back**, so blocking a token for every other donor costs 0.5% of the cap: $12.50 per token per chain per day at the $2,500 reference cap. For anyone else it costs the full cap, which goes to the charity. The same limit is reached with no attacker once five donors give $500 on one day. | `test-foundry/findings/Governance.findings.t.sol::test_FINDING_F5_*` (fails) | Works as documented; the consequence is not documented. Limited by charity vetting. No funds are at risk. | (a) accept, choose launch caps with real daily volume in mind, monitor `ExceedsDailyCap` reverts and deactivate an abusive charity; (b) add a per-donor cap, which means re-audit |
| **F6** | Medium | The admin key owns `DonationV3` directly, so `updatePlatformFeeRate` (up to 5%), `updateTreasury`, `setTokenConfig(s)`, `transferOwnership` and `renounceOwnership` take effect **at once**, not only `pause`/`unpause`. A stolen key could raise the fee to 5% and redirect fees and tips in one block. It could not redirect the charity's share, because the registry is behind the 72h timelock. | `test-foundry/findings/Governance.findings.t.sol::test_FINDING_F6_*` (fails) | Deliberate for pausing (`V2_AUDIT_SCOPE.md` §5). The wider effect is not listed there, and the `DonationV3` NatSpec still says the 72h timelock owns admin configuration. | (a) accept, correct the docs and rely on hardware-wallet custody and event alerts; (b) make the 72h timelock the owner and add a separate instant pause role, which means re-audit |
| **O1** | Low | `renounceOwnership()` is inherited and not disabled on both contracts. A renounce would permanently freeze configuration, pause/unpause, treasury and registry management. | Manual review; non-owner attempts covered by P6 fuzz | On `CharityRegistry` this needs a 72h timelock op. On `DonationV3` it is **one immediate admin-key transaction**, after which the contract can never be paused, unpaused or reconfigured. | Accept and document, or override to revert, which means re-audit |
| **O2** | Informational | `_setTokenConfig` does not check `minDonation ≤ perTxCap`; the owner can enable a token that no donation can satisfy. | Model and handler (config `minRel = gtcap` accepted) | Config footgun only. | Accept; add a deploy/ops check |
| **O3** | Informational | `DonationProcessed` ABI parameter names `charityAmount`/`platformTip` actually carry `netToCharity`/`totalToTreasury` (as documented in §3.5). Indexers reading names could misinterpret them. | Event decoding in P1/P7 | Naming only. | Accept and document for indexers |
| **O4** | Informational | "Fee rate stays 50 bps" holds only absent governance: `updatePlatformFeeRate` lets the owner set 0…500. The constructor `require` checks only the initial value. | P2 encoded accordingly | Matches §3.2 (bounded by `MAX_FEE_RATE`). | Accept; the task wording is stricter than the documented design |
| **O5** | Informational | `totalReceived[charity]` and `donations[donor][charity]` add raw units of every token together, so USDC (6 decimals), DAI (18) and the native coin are summed into one number with no meaning once a charity receives more than one asset. | Manual review of `_processDonation` / `_donateNative` | Reporting only; no transfer or check reads these values. | Accept; indexers and the webapp must use `DonationProcessed` amounts per token, never these totals |
| S1, S2 | Low / Info | Slither `timestamp` and `low-level-calls` on DonationV3 | `SLITHER_V2.md` | Already documented as accepted in `V2_AUDIT_SCOPE.md` | Owner to confirm |

No finding is a conservation, authorization, deny-by-default, reentrancy or charity-routing failure: P1, P3, P5, P6 and P7 hold in every run and are killed by every relevant mutant.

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

13/13 mutants killed. The tree was never mutated (`git status contracts/` was clean before and after).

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
npm run test:fuzz:findings        # open findings F1/F2/F5/F6: EXPECTED to fail until decided
npm run test:fuzz:mutation        # mutation check (scratch copies outside the repo)
FOUNDRY_PROFILE=campaign FOUNDRY_INVARIANT_RUNS=5000 FOUNDRY_INVARIANT_DEPTH=256 forge test --fuzz-seed 0x1   # long, = CI
npm run test:props                # supplementary fast-check suite (not ac-2 evidence)
npm test                          # unchanged unit tests (322)
```
