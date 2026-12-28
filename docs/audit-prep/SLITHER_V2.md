# GIV-1045 · Slither static analysis of the frozen V2 scope (ac-1)

**Scope:** `contracts/DonationV3.sol`, `contracts/CharityRegistry.sol`, `contracts/GiveTimelockController.sol` (frozen for the external audit GIV-1036, `docs/V2_AUDIT_SCOPE.md`).
**Code analysed:** `origin/main` @ `fdc7fe1` (no contract changes in this PR).
**Date:** 2026-12-05.

> **Re-run 2026-12-28** with the same pinned versions, first on `main` @ `5c973ea` and then on the fixed contracts @ `5624ae1`. Both gave the same result: default pass 19 in the repository and 0 in V2 files; second pass 22, with only S1 and S2 in V2 files. The artifacts in `slither/` are from the fixed contracts, so line numbers there differ from the table below.
>
> **S1 and S2 were accepted by the owner (Rodrigo) on 2026-12-28.**

## Tooling

| Item | Version |
|---|---|
| slither-analyzer | 0.11.6 (pip, virtualenv outside the repo, pinned; full lock in `slither/slither-venv-requirements.lock.txt`) |
| solc-select / solc | 1.2.0 / 0.8.22+commit.4fc1097e |
| crytic-compile | 0.4.2 |
| Hardhat (compile) | 2.29.2, optimizer 200 runs |
| Config | repo `slither.config.json` (unchanged: excludes `naming-convention`, `solc-version`, `pragma`; filters `node_modules,test,scripts,contracts/legacy`) |

Commands (same as `npm run slither:json` / `slither:sarif` plus `--hardhat-ignore-compile`):

```bash
npx hardhat compile
slither . --hardhat-artifacts-directory artifacts --compile-force-framework hardhat --hardhat-ignore-compile \
  --json slither-results.json --sarif slither-results.sarif
node scripts/annotate-slither-sarif.cjs slither-results.sarif
# second pass with inline suppressions disabled, to show what the slither-disable comments hide:
slither . ... --show-ignored-findings --json slither-results-show-ignored.json
```

Absolute paths in the JSON/SARIF were replaced with `<repo>`; nothing else was edited.

## Results

| Pass | Total results (whole repo) | Results in V2 files |
|---|---|---|
| Default (repo config, inline suppressions honoured) | 19 | **0** |
| `--show-ignored-findings` | 22 | **2** (both already dispositioned, below) |

### V2 findings and dispositions

These are the only Slither results on the frozen V2 files. Both are suppressed inline and documented in `docs/V2_AUDIT_SCOPE.md` §"Static-analysis dispositions" (commits `97101c9`, `78fb14f`). Nothing new or changed since that triage.

| # | Detector (impact/confidence) | Location | Proposed disposition | Status |
|---|---|---|---|---|
| S1 | `timestamp` (Low/Medium) | `DonationV3._checkTokenCaps` L290, `block.timestamp >= cfg.dailyWindowStart + CAP_WINDOW` | **Accepted with reason** (existing): cumulative 24h cap; validator drift of seconds is immaterial. See also fuzz finding F1: the window is a fixed bucket, which is a design question, not a timestamp-manipulation one. | Accepted by the owner, 2026-12-28 |
| S2 | `low-level-calls` (Informational/High) | `DonationV3._donateNative` L531, L537 | **Accepted with reason** (existing): native value cannot use SafeERC20; both return values are checked with `require`. Reentrancy is closed by `nonReentrant` (fuzz P8b). | Accepted by the owner, 2026-12-28 |

`CharityRegistry.sol` and `GiveTimelockController.sol`: no results in either pass.

### Results outside the V2 scope (not triaged here)

All 19 default-pass results are in legacy and sibling contracts that are out of the external-audit scope: `PortfolioFunds` (11: `timestamp`×5, `low-level-calls`×3, `calls-loop`, `unindexed-event-address`, `unused-state`), `CharityScheduledDistribution` (4), `DurationDonation` (3), `VolunteerVerification` (1). They are included in the raw artifacts for completeness only.

## Artifacts (this folder)

- `slither/slither-results.json`: raw JSON, default pass
- `slither/slither-results.sarif`: SARIF, annotated with `security-severity` by `scripts/annotate-slither-sarif.cjs` (as in CI)
- `slither/slither-results-show-ignored.json`: raw JSON with inline suppressions disabled
- `slither/slither-output.log`: console output
- `slither/slither-venv-requirements.lock.txt`: `pip freeze` of the virtualenv used

Before this PR no Slither artifact was committed. CI (`slither-analysis.yml`) uploads SARIF/JSON as workflow artifacts with 30-day retention.
