# CLAUDE.md - Give Protocol Smart Contracts

Solidity smart contracts for Give Protocol's non-custodial charitable giving. The MVP launches on six EVM chains: Base, Arbitrum, Polygon, Avalanche, Ethereum and Optimism (MVP Specification section 5). Part of the Give Protocol distributed repository architecture.

## Current direction (read first)

- **MVP contracts are `DonationV3` and `CharityRegistry`** (the "V2" architecture, board-closed Option A). Both are **non-upgradeable**: no UUPS or proxy, no `Initializable`, no storage gap. A fix is a redeploy plus configuration, not an upgrade. Full scope and audit notes: `docs/V2_AUDIT_SCOPE.md`.
- **Moonbeam/Moonbase is legacy.** The project originally targeted Moonbeam. It is not a launch chain. `deploy:moonbase` and `deploy:moonbeam` and `deployments/moonbase.json` are historical test infrastructure; do not use them for MVP work.
- **`DurationDonation` is legacy (V1).** It is an upgradeable (UUPS) contract and is deployed on several chains (see `deployments/addresses.json`). It is not the MVP donation contract. Do not extend it or build new features on it. Changes to it are limited to the upgrade tooling and runbooks (`docs/UPGRADE_RUNBOOK.md`, `docs/LIVE_UPGRADE_RUNBOOK.md`, `scripts/live-upgrade.cjs`) and need Rod's explicit approval.
- **Do not change `DonationV3.sol` or `CharityRegistry.sol` casually.** They are scoped for external audit, and later changes void audit results. Any change needs a stated reason, a requirement ID, and Rod's approval. The last re-scope was 2026-11-27 (per-token `minDonation`).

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
npm run deploy:<network>     # via scripts/deploy-universal.cjs; networks: base-sepolia, optimism-sepolia, base, optimism, ethereum, arbitrum, polygon, avalanche
```

Mainnet deployments and admin-key actions need Rod's explicit approval; never run them on your own.

## Smart Contracts

In `/contracts/`:

**MVP (in audit scope)**
- **DonationV3.sol**: direct ERC20 and native donations to the registered charity wallet; 0.5% platform fee (50 bps, invariant-checked); per-token allowlist, per-transaction and rolling 24h caps, per-token minimum; `bytes32 causeId` emitted in `DonationProcessed` (MVP-DON-04).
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
- **deploy-universal.cjs** / **verify-universal.cjs**: current multi-chain deploy and verify scripts.
- **stage1-token-config.cjs**: stage-1 token caps and allowlist configuration.
- **live-upgrade.cjs**, **rehearse-upgrade-fork.cjs**: legacy upgrade tooling for V1.
- **deploy-moonbase.cjs**, **deploy-portfolio-funds*.cjs**, **create-test-schedules.cjs**: legacy.

## Environment Setup

`.env` file required (never commit it):
- `PRIVATE_KEY`: deployer key (testnets only for agents; mainnet and admin keys are hardware wallets held by Rod, never in `.env`)
- `<CHAIN>_RPC_URL` per network (e.g. `BASE_RPC_URL`, `ARBITRUM_RPC_URL`); defaults to public RPCs if unset
- `ETHERSCAN_API_KEY` / `BASESCAN_API_KEY`: contract verification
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
