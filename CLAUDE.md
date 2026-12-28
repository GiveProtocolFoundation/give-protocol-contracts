# CLAUDE.md - Give Protocol Smart Contracts

Solidity smart contracts for Give Protocol's non-custodial charitable giving. The MVP launches on six EVM chains: Base, Arbitrum, Polygon, Avalanche, Ethereum and Optimism (MVP Specification section 5). Part of the Give Protocol distributed repository architecture.

## Current direction (read first)

- **MVP contracts are `DonationV3` and `CharityRegistry`** (the "V2" architecture, board-closed Option A). Both are **non-upgradeable**: no UUPS or proxy, no `Initializable`, no storage gap. A fix is a redeploy plus configuration, not an upgrade. Full scope and audit notes: `docs/V2_AUDIT_SCOPE.md`.
- **Moonbeam/Moonbase is legacy.** The project originally targeted Moonbeam. It is not a launch chain. `deploy:moonbase` and `deploy:moonbeam` and `deployments/moonbase.json` are historical test infrastructure; do not use them for MVP work.
- **`DurationDonation` is legacy (V1).** It is an upgradeable (UUPS) contract and is deployed on several chains (see `deployments/addresses.json`). It is not the MVP donation contract. Do not extend it or build new features on it. Changes to it are limited to the upgrade tooling and runbooks (`docs/UPGRADE_RUNBOOK.md`, `docs/LIVE_UPGRADE_RUNBOOK.md`, `scripts/live-upgrade.cjs`) and need Rod's explicit approval.
- **Do not change `DonationV3.sol` or `CharityRegistry.sol` casually.** They are scoped for external audit, and later changes void audit results. Any change needs a stated reason, a requirement ID, and Rod's approval. The last re-scope was 2026-12-28 (timelock owner with instant pauser, cap window kept on re-config, renounce disabled).

## Repository Structure

This is the **contracts** repository, one of the Give Protocol repositories:
- **give-protocol-webapp**: React/Vite Progressive Web App
- **give-protocol-contracts** (this repo): Solidity smart contracts and Hardhat infrastructure
- **give-protocol-docs**: Jekyll documentation site
- **give-protocol-backend**: Supabase backend and admin functions (older; check the webapp's `supabase/` for current functions)

## Essential Commands

```bash
npm run compile              # Compile Solidity contracts
npm run test                 # Run Hardhat tests (test/*.js)
npm run test:coverage        # Run test coverage report
npm run lint:sol             # Run Solhint on contracts
npm run slither              # Static analysis (Slither)
npm run fuzz:arm             # Arm fuzzing tests (Scribble)
npm run fuzz:run             # Run fuzzing tests
npm run fuzz:disarm          # Disarm fuzzing tests
npm run deploy:v2:<testnet>  # V2-only via scripts/deploy-v2.cjs (base-sepolia, optimism-sepolia, ethereum-sepolia, arbitrum-sepolia, polygon-amoy, avalanche-fuji)
npm run verify:v2:<testnet>  # Verify all V2 contracts (Etherscan V2; Routescan for avalanche-fuji)
npm run check:v2:<testnet>   # Read-only assertions on roles, registry state, fee, and token configs
npm run deploy:<network>     # Legacy V1 via scripts/deploy-universal.cjs (mainnets require ALLOW_LEGACY_MAINNET_DEPLOY=1)
```

Mainnet deployments and admin-key actions need Rod's explicit approval; never run them on your own.

## Smart Contracts

In `/contracts/`:

**MVP (in audit scope)**
- **DonationV3.sol**: direct ERC20 and native donations to the registered charity wallet; 0.5% platform fee (50 bps, invariant-checked); owned by the 72-hour timelock, with a separate instant `pauser` role; per-token allowlist, per-transaction and fixed 24h-window caps, per-token minimum; `bytes32 causeId` emitted in `DonationProcessed` (MVP-DON-04).
- **CharityRegistry.sol**: standalone registry of verified charity wallets (MVP-SEC-05); owned by the 72-hour `GiveTimelockController`.
- **GiveTimelockController.sol**: 72-hour timelock used as governance owner.

**Legacy / not MVP** (do not extend; the spec marks these LATER or OUT of MVP unless noted)
- **DurationDonation.sol** and `legacy/DurationDonationV1.sol`: V1 upgradeable donation contract (see above).
- **PortfolioFunds.sol**: pooled funds; OUT of MVP.
- **CharityScheduledDistribution.sol**, **DistributionExecutor.sol**: scheduled distributions; not in the MVP scope.
- **FiatDonationAttestation.sol**: attestations; OUT of MVP.
- **VolunteerVerification.sol**: check the spec before touching; volunteer tracking is in MVP, on-chain attestation is not.
- **MockERC20.sol**: test helper.

## Deployment Scripts

In `/scripts/`:
- **deploy-v2.cjs** / **v2-deploy-lib.cjs**: V2-only launch testnet deployment (`MockERC20` 18dp, `MockERC20Decimals` 6dp, 72h `TimelockController`, `CharityRegistry`, `DonationV3`) with resume checkpoints, role/mainnet-address guards, and non-destructive writes to `deployments/v2/<network>.json` + `addresses.json[network].v2`.
- **verify-v2.cjs**: Explorer verification for V2 testnet records (Etherscan V2 for 5 chains; Routescan `testnet.snowtrace.io` for Avalanche Fuji `43113` because Etherscan V2 returns 502). Exits non-zero on failure.
- **check-v2.cjs**: Read-only post-deploy assertion check for timelock delay/roles, registry ownership & A/B/C state, `DonationV3` config, and token caps.
- **stage1-token-config.cjs**: legacy Stage-1 token config plus separate `v2TestnetTokenConfigFor` for V2 launch testnets.
- **deploy-universal.cjs** / **verify-universal.cjs**: legacy multi-contract scripts; mainnets are refused unless `ALLOW_LEGACY_MAINNET_DEPLOY=1`.
- **live-upgrade.cjs**, **rehearse-upgrade-fork.cjs**: legacy upgrade tooling for V1.
- **deploy-moonbase.cjs**, **deploy-portfolio-funds*.cjs**, **create-test-schedules.cjs**: legacy.

## Environment Setup

`.env` file required (never commit it):
- `TESTNET_DEPLOYER_PRIVATE_KEY`: dedicated deployer/admin key for the 6 launch testnets (no fallback to `PRIVATE_KEY`)
- `TESTNET_TREASURY_ADDRESS`, `TESTNET_DONOR_ADDRESS`, `TESTNET_CHARITY_A_ADDRESS`, `TESTNET_CHARITY_B_ADDRESS`, `TESTNET_CHARITY_C_ADDRESS`: required distinct non-mainnet addresses for `deploy-v2.cjs`
- `PRIVATE_KEY`: legacy scripts only (never used by launch testnets)
- `<CHAIN>_RPC_URL` per network (e.g. `BASE_SEPOLIA_RPC_URL`, `POLYGON_AMOY_RPC_URL`); defaults to public RPCs if unset
- `ETHERSCAN_API_KEY` / `BASESCAN_API_KEY`: Etherscan V2 contract verification (5 testnets)
- `SNOWTRACE_API_KEY`: optional Routescan key for Avalanche Fuji verification
- `HARDHAT_FORK_URL`: optional, for fork tests
- `MOONBEAM_API_KEY`: legacy only

## Testing

- Unit tests in `/test/` using Hardhat and Chai
- Coverage reports generated in `/coverage/`
- Gas reporting via hardhat-gas-reporter (`REPORT_GAS=1`)

## Security

- Fuzzing via Scribble (`npm run fuzz:arm` -> `npm run fuzz:run`)
- Slither and Trivy run in GitHub Actions and feed code scanning
- Dependency auditing via npm audit

## Git Workflow

1. Run `npm run compile` to verify contracts compile
2. Run `npm test` before committing
3. Run `npm run lint:sol` to check Solidity style
4. Keep commits focused on single logical changes

## Requirement IDs (MVP traceability)

Give Protocol work is tracked against the MVP Specification using stable requirement IDs such as `MVP-DON-04` or `MVP-SEC-01`. When your change relates to a requirement:

- Put the ID in the commit subject and the PR title, e.g. `fix(webapp): keep causeId through forwarding [MVP-DON-04]`.
- If a change relates to no requirement (dependency bumps, refactors, tooling), write `[no-MVP]` instead.
- Say in the PR body which acceptance criterion the change addresses, and do not claim a requirement is done until its acceptance test has run and passed.
