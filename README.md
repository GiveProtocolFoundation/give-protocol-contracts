# Give Protocol Smart Contracts

Smart contracts powering Give Protocol, a Delaware-based 501(c)(3) nonprofit building transparent, blockchain-based charitable giving infrastructure. These contracts handle donation processing, recurring distributions, portfolio fund management, and volunteer verification across multiple EVM-compatible networks.

## Security and Trust

Security is the top priority for contracts handling charitable funds. The following measures are in place:

**Smart Contract Protections:**
- OpenZeppelin v5.4 battle-tested libraries (ReentrancyGuard, Pausable, AccessControl, SafeERC20)
- Checks-effects-interactions pattern enforced throughout
- All external calls protected against reentrancy
- Owner-only administrative functions with role-based access control
- Emergency pause functionality on all donation contracts

**Static Analysis and Fuzzing:**
- Slither static analysis integrated into CI (`npm run slither`)
- ConsenSys Diligence Fuzzing via Scribble annotations
- Solhint linting for Solidity best practices
- DeepSource and SonarCloud code quality scanning
- GitHub Actions security scanning (Trivy)

**Testing:**
- 1,670 lines of test code across 4 test suites
- Gas usage reporting for all contract methods
- Solidity coverage reports (`npm run test:coverage`)

**Audits:**
- No formal third-party audit has been completed yet. One is planned before mainnet deployment.

**Security Contact:**
- Report vulnerabilities to security@giveprotocol.io
- See [SECURITY.md](SECURITY.md) for the full responsible disclosure policy.

## Protocol Overview

Give Protocol's smart contracts implement a complete charitable giving system with three core financial flows:

```mermaid
flowchart TD
    A[Donor] -->|ERC20 or Native Currency| B{Donation Type}
    B -->|Direct| C[DurationDonation]
    B -->|Recurring| D[CharityScheduledDistribution]
    B -->|Portfolio| E[PortfolioFunds]

    C -->|Platform Fee 0.5%| F[Treasury]
    C -->|Optional Tip| F
    C -->|Donation Amount| G[Charity Wallet]
    C -->|Tax Receipt| H[On-Chain Receipt]

    D -->|Monthly Distribution| I[DistributionExecutor]
    I -->|Platform Fee 0.5%| F
    I -->|Monthly Amount| G

    E -->|Equal Split| J[Charity Pool]
    E -->|Platform Fee 0.5%| F
    J -->|Claim| G
```

**Platform Fee Structure:**
- Default platform fee: 0.5% (50 basis points)
- Maximum cap: 5% (500 basis points), enforced on-chain
- Optional donor tips: 5%, 10%, or 20% suggested tiers
- All donations (including tips) are tax-deductible; dual-beneficiary receipts are generated on-chain

**Minimum Donation Thresholds:**
- Direct donations: 0.001 tokens (1e15 wei)
- Scheduled donations: $10 USD equivalent per month (validated via on-chain token price)

**Stage-1 Per-Token Caps and Allowlist (`DurationDonation`):**
- **Deny-by-default allowlist:** Every asset (ERC20 token address, or `address(0)` for native currency) is disabled by default (`tokenConfigs[token].enabled == false`, `perTxCap == 0`, `dailyCap == 0`). Donations in any non-allowlisted or removed token revert with `TokenNotAllowed(token)`.
- **Per-transaction and rolling-24h caps:** Each enabled token has a per-transaction principal cap (`perTxCap > 0`) and a rolling 24-hour (`CAP_WINDOW = 24 hours`) cumulative principal cap (`dailyCap >= perTxCap`) enforced on `charityAmount` before any token transfer. Donations exceeding these limits revert with `ExceedsPerTxCap(token, amount, cap)` or `ExceedsDailyCap(token, amount, dailyVolume, cap)`.
- **Governance & atomic initialization (`initializeV2`):** Token configurations are managed by the contract owner (72-hour `TimelockController`) via `setTokenConfig(token, enabled, perTxCap, dailyCap)` or initialized atomically during a UUPS upgrade via `upgradeToAndCall(newImpl, initializeV2(tokens, configs))` (`reinitializer(2)`), which validates and stores the configured initial values on-chain.
- **Stage-1 initial values:** Upon deployment (prior to `initializeV2` or `setTokenConfig`), all tokens have `{ enabled: false, perTxCap: 0, dailyCap: 0, dailyWindowStart: 0, dailyVolume: 0 }` (deny-by-default). During the Stage-1 atomic upgrade (`initializeV2`), each allowlisted asset is initialized with `enabled = true` and its chain-specific Stage-1 caps (e.g., `500` token units per transaction / `2,500` token units per 24h rolling window in standard test/reference configurations), while any unconfigured token remains disabled (`enabled = false`).

## Contracts

### DonationV3.sol (V2 Non-Upgradeable Donation Contract)

Frozen, non-upgradeable V2 direct donation contract (Board-closed Option A, [docs/V2_AUDIT_SCOPE.md](docs/V2_AUDIT_SCOPE.md)). Consumes the standalone `CharityRegistry` (`MVP-SEC-05`), emits the `bytes32 indexed causeId` cause/program identifier in `DonationProcessed` and stores it in on-chain tax receipts (`MVP-DON-04`), enforces the deny-by-default per-token allowlist and Stage-1 per-tx (`500` token units) and fixed 24h-window (`2,500` token units) caps (`MVP-SEC-02`; USD-equivalent at config time), and initializes `platformFeeRate = 50` (0.5%) with an on-chain post-init invariant check and post-deploy verification (`MVP-DON-02`). The deploy script initializes the chain's Stage-1 allowlist/caps in the constructor (`scripts/stage1-token-config.cjs`) and refuses to deploy a chain with no reviewed config.

**Key methods:** `processDonation(charity, token, charityAmount, platformTip, causeId)`, `donateNative(charity, platformTip, causeId)`, `setTokenConfig()`, `setTokenConfigs()`, `setCharityRegistry()`, `pause()`, `unpause()`, `setPauser()`

**Governance:** owned by the 72-hour `TimelockController`. A separate `pauser` (the admin key) can pause and unpause at once and has no other power. `renounceOwnership()` is disabled.

### CharityRegistry.sol

Standalone, non-upgradeable registry of verified charity addresses (`MVP-SEC-05`) owned by the 72-hour `TimelockController`. Shared across `DurationDonation` and `DonationV3` so deploying new donation contracts never requires re-registering charities.

**Key methods:** `registerCharity()`, `registerCharities()`, `updateCharityStatus()`, `isRegistered()`, `isActive()`

### DurationDonation.sol

Core donation contract for direct giving. Accepts both ERC20 tokens and native currency (ETH/GLMR/DEV) subject to the owner-managed per-token allowlist and per-transaction / rolling-24h caps (`tokenConfigs`). Generates on-chain tax receipts with dual-beneficiary support (charity + platform tip). Reads charity registration and active status from `CharityRegistry` and supports pausable operations.

**Key methods:** `processDonation()`, `donateNative()`, `setTokenConfig()`, `initializeV2()`, `setCharityRegistry()`

### PortfolioFunds.sol

Curated charity portfolio management. Donors contribute to a named fund containing up to 10 charities with fixed distribution ratios. Charities claim their allocations (single or batch). Governance-controlled ratio updates are supported but not yet activated.

**Key methods:** `createPortfolioFund()`, `donateToFund()`, `claimFunds()`, `claimMultipleTokens()`

### CharityScheduledDistribution.sol

Recurring monthly donations over 1-60 months. Validates minimum $10 USD per month using on-chain token pricing. Donors can cancel at any time and receive a refund of the remaining balance. Monthly distributions are executed by the DistributionExecutor.

**Key methods:** `createSchedule()`, `executeDistributions()`, `cancelSchedule()`, `setTokenPrice()`

### VolunteerVerification.sol

On-chain verification of volunteer applications and hours. Charities register and then verify volunteer contributions, creating immutable records of service.

**Key methods:** `verifyApplication()`, `verifyHours()`, `checkApplicationVerification()`

### DistributionExecutor.sol

Batch execution helper for CharityScheduledDistribution. Processes up to 100 scheduled distributions per call.

**Key method:** `executeDistributionBatch(startId, endId)`

## Deployed Addresses

### Moonbase Alpha (Testnet -- Chain ID: 1287)

| Contract | Address |
|----------|---------|
| DurationDonation | `0xFbcB6a8aFd5ec1CEC27065CB565C3dd8578E921F` |
| CharityScheduledDistribution | `0xeD6E35A0fa75d4330b7c6Fc02A2EE61AA25386F0` |
| DistributionExecutor | `0x3C1d1f67Bb190119d0727fafA59977cAA424A4AB` |
| VolunteerVerification | `0xEEE43F7c205e93F1eD665d656C3Eb74a977be5d0` |
| MockERC20 (test token) | `0x0A21b2D5c9A20cC9EDE60C3257d6f40B7CD7eC40` |

Deployer: `0x8cFc24Ad1CDc3B80338392f17f6e6ab40552e1C0`
Deployed: November 25, 2025

Verify contracts on [Moonscan (Moonbase)](https://moonbase.moonscan.io/).

### Base, Optimism, Moonbeam (Mainnet)

Mainnet deployments are pending. The deployment infrastructure supports all six target networks. See the [Deployment](#deployment) section for details.

## Getting Started

### Prerequisites

- Node.js 18+
- npm

### Installation

```bash
git clone https://github.com/GiveProtocol/give-protocol-contracts.git
cd give-protocol-contracts
npm install
```

### Environment Configuration

Copy `.env.example` to `.env` and fill in the required values:

```env
# Deployer wallet (never commit this)
PRIVATE_KEY=your_private_key_here

# Treasury addresses (one per target network)
BASE_TREASURY_ADDRESS=0x...
OPTIMISM_TREASURY_ADDRESS=0x...
MOONBEAM_TREASURY_ADDRESS=0x...

# RPC endpoints (defaults provided for public RPCs)
MOONBASE_RPC_URL=https://rpc.api.moonbase.moonbeam.network
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
OPTIMISM_SEPOLIA_RPC_URL=https://sepolia.optimism.io

# Block explorer API keys (for contract verification)
MOONSCAN_API_KEY=
BASESCAN_API_KEY=
OPTIMISM_ETHERSCAN_API_KEY=

# Gas reporting (optional)
REPORT_GAS=true
COINMARKETCAP_API_KEY=
```

## Development

```bash
# Compile contracts (Solidity 0.8.20, optimizer: 200 runs)
npm run compile

# Run test suite
npm run test

# Generate coverage report
npm run test:coverage

# Lint Solidity files
npm run lint:sol

# Run Slither static analysis
npm run slither

# Start local Hardhat node
npm run node
```

### Fuzzing

The project uses ConsenSys Diligence Fuzzing with Scribble annotations:

```bash
npm run fuzz:arm     # Instrument contracts with Scribble
npm run fuzz:run     # Run fuzzing campaign
npm run fuzz:disarm  # Remove instrumentation
```

See [FUZZING.md](FUZZING.md) for setup details.

## Deployment

### V2 Launch Testnets (`scripts/deploy-v2.cjs`)

Use the V2-only scripts for `DonationV3` and `CharityRegistry` on the six launch testnets (Base Sepolia, Optimism Sepolia, Ethereum Sepolia, Arbitrum Sepolia, Polygon Amoy, Avalanche Fuji). Records are written to `deployments/v2/<network>.json` and merged under `addresses.json[network].v2` without modifying existing V1 entries.

```bash
# Local dry run (no live transactions)
npx hardhat run scripts/deploy-v2.cjs --network hardhat

# Deploy, verify, and run read-only checks on a launch testnet
npm run deploy:v2:base-sepolia
npm run verify:v2:base-sepolia
npm run check:v2:base-sepolia
```

Available suffixes for `deploy:v2:*`, `verify:v2:*`, and `check:v2:*`: `base-sepolia`, `optimism-sepolia`, `ethereum-sepolia`, `arbitrum-sepolia`, `polygon-amoy`, `avalanche-fuji`.

Required env vars (see `.env.example`): `TESTNET_DEPLOYER_PRIVATE_KEY` (no fallback to `PRIVATE_KEY`), `TESTNET_TREASURY_ADDRESS`, `TESTNET_DONOR_ADDRESS`, `TESTNET_CHARITY_A_ADDRESS`, `TESTNET_CHARITY_B_ADDRESS`, and `TESTNET_CHARITY_C_ADDRESS`. All six addresses must be valid, non-zero, distinct, and must not match any recorded mainnet role address in `deployments/`.

Verification uses Etherscan V2 (`ETHERSCAN_API_KEY`) for five testnets and Routescan (`testnet.snowtrace.io`, optional `SNOWTRACE_API_KEY`) for Avalanche Fuji (`43113`), because Etherscan V2 returns HTTP 502 for chain ID `43113`.

### Legacy Universal Deployment (`scripts/deploy-universal.cjs`)

`scripts/deploy-universal.cjs` deploys the legacy V1 contract suite (`DurationDonation`, `PortfolioFunds`, etc.). Mainnet runs are refused unless `ALLOW_LEGACY_MAINNET_DEPLOY=1` is explicitly set.

```bash
# Legacy testnet helpers
npm run deploy:base-sepolia
npm run deploy:optimism-sepolia
```

See [DEPLOY_TO_MOONBASE.md](DEPLOY_TO_MOONBASE.md) for historical Moonbase notes.

### Supported V2 Launch Testnets

| Network | Chain ID | Explorer | Verification |
|---------|----------|----------|--------------|
| Base Sepolia | 84532 | [sepolia.basescan.org](https://sepolia.basescan.org/) | Etherscan V2 |
| Optimism Sepolia | 11155420 | [sepolia-optimism.etherscan.io](https://sepolia-optimism.etherscan.io/) | Etherscan V2 |
| Ethereum Sepolia | 11155111 | [sepolia.etherscan.io](https://sepolia.etherscan.io/) | Etherscan V2 |
| Arbitrum Sepolia | 421614 | [sepolia.arbiscan.io](https://sepolia.arbiscan.io/) | Etherscan V2 |
| Polygon Amoy | 80002 | [amoy.polygonscan.com](https://amoy.polygonscan.com/) | Etherscan V2 |
| Avalanche Fuji | 43113 | [testnet.snowtrace.io](https://testnet.snowtrace.io/) | Routescan |

## Project Structure

```
give-protocol-contracts/
├── contracts/                # Solidity source files
│   ├── DurationDonation.sol
│   ├── PortfolioFunds.sol
│   ├── CharityScheduledDistribution.sol
│   ├── VolunteerVerification.sol
│   ├── DistributionExecutor.sol
│   └── MockERC20.sol
├── test/                     # Hardhat + Chai test suites
├── scripts/                  # Deployment and utility scripts
├── deployments/              # Deployed contract addresses (JSON)
├── hardhat.config.cjs        # Hardhat configuration
├── .env.example              # Environment variable template
├── SECURITY.md               # Security policy
├── DEPLOY_TO_MOONBASE.md     # Deployment guide
└── FUZZING.md                # Fuzzing setup guide
```

## Dependencies

- **@openzeppelin/contracts ^5.4.0** -- Access control, token safety, reentrancy guards
- **@chainlink/contracts ^1.4.0** -- Price feed oracles
- **hardhat ^2.26.3** -- Compilation, testing, deployment
- **solidity-coverage ^0.8.16** -- Code coverage
- **slither ^0.7.10** -- Static security analysis
- **solhint ^5.2.0** -- Solidity linting

## Repository Context

This repository is part of the Give Protocol multi-repo architecture:

| Repository | Purpose |
|------------|---------|
| [give-protocol-contracts](https://github.com/GiveProtocol/give-protocol-contracts) | Smart contracts (this repo) |
| [give-protocol-webapp](https://github.com/GiveProtocol/give-protocol-webapp) | React web application |
| [give-protocol-backend](https://github.com/GiveProtocol/give-protocol-backend) | Supabase database and admin |
| [give-protocol-docs](https://github.com/GiveProtocol/give-protocol-docs) | Documentation site |

## License

UNLICENSED -- Private Repository
