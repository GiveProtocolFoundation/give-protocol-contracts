const hre = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
const { stage1TokenConfigFor } = require("./stage1-token-config.cjs");

/**
 * Chain-specific configuration for deployment
 */
const CHAIN_CONFIG = {
  // Testnets
  baseSepolia: {
    name: "Base Sepolia",
    treasuryEnvKey: "BASE_TREASURY_ADDRESS",
    explorerName: "Basescan",
    nativeSymbol: "ETH",
    isTestnet: true,
  },
  optimismSepolia: {
    name: "Optimism Sepolia",
    treasuryEnvKey: "OPTIMISM_TREASURY_ADDRESS",
    explorerName: "Optimism Etherscan",
    nativeSymbol: "ETH",
    isTestnet: true,
  },
  moonbase: {
    name: "Moonbase Alpha",
    treasuryEnvKey: "MOONBEAM_TREASURY_ADDRESS",
    explorerName: "Moonscan",
    nativeSymbol: "DEV",
    isTestnet: true,
  },
  // Mainnets
  base: {
    name: "Base",
    treasuryEnvKey: "BASE_TREASURY_ADDRESS",
    explorerName: "Basescan",
    nativeSymbol: "ETH",
    isTestnet: false,
  },
  optimism: {
    name: "Optimism",
    treasuryEnvKey: "OPTIMISM_TREASURY_ADDRESS",
    explorerName: "Optimism Etherscan",
    nativeSymbol: "ETH",
    isTestnet: false,
  },
  moonbeam: {
    name: "Moonbeam",
    treasuryEnvKey: "MOONBEAM_TREASURY_ADDRESS",
    explorerName: "Moonscan",
    nativeSymbol: "GLMR",
    isTestnet: false,
  },
  ethereum: {
    name: "Ethereum",
    treasuryEnvKey: "ETHEREUM_TREASURY_ADDRESS",
    explorerName: "Etherscan",
    nativeSymbol: "ETH",
    isTestnet: false,
  },
  arbitrum: {
    name: "Arbitrum One",
    treasuryEnvKey: "ARBITRUM_TREASURY_ADDRESS",
    explorerName: "Arbiscan",
    nativeSymbol: "ETH",
    isTestnet: false,
  },
  polygon: {
    name: "Polygon PoS",
    treasuryEnvKey: "POLYGON_TREASURY_ADDRESS",
    explorerName: "Polygonscan",
    nativeSymbol: "POL",
    isTestnet: false,
  },
  avalanche: {
    name: "Avalanche C-Chain",
    treasuryEnvKey: "AVALANCHE_TREASURY_ADDRESS",
    explorerName: "Snowtrace",
    nativeSymbol: "AVAX",
    isTestnet: false,
  },
};

// Timelock delays
const FUND_HOLDING_DELAY = 72 * 60 * 60; // 72 hours
const RECORD_KEEPING_DELAY = 24 * 60 * 60; // 24 hours

/**
 * Retry helper: public RPCs sometimes return stale storage reads right after a deploy.
 * @param {string} proxyAddress - Address of the deployed proxy.
 * @param {number} [attempts=5] - Maximum number of read attempts.
 * @param {number} [delayMs=4000] - Delay between attempts in milliseconds.
 * @returns {Promise<string>} The EIP-1967 implementation address.
 */
async function getImplWithRetry(proxyAddress, attempts = 5, delayMs = 4000) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await hre.upgrades.erc1967.getImplementationAddress(proxyAddress);
    } catch (err) {
      lastError = err;
      if (i < attempts - 1) {
        console.log(`     [RETRY ${i + 1}/${attempts}] RPC read failed (${err.message.slice(0, 80)}), retrying in ${delayMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

/**
 * Send a role-management transaction with an explicit pending nonce,
 * EIP-1559 pricing, and idempotent state checks.
 *
 * Public RPCs sometimes drop the HTTP response after already accepting a
 * transaction; the automatic resend then double-broadcasts the same nonce and
 * the node rejects it ("replacement transaction underpriced"), which aborted
 * both the Polygon and Avalanche deploys mid-run (GIV-774). An explicit nonce
 * eliminates the race; `checkDone` skips re-sends when a prior attempt
 * actually landed, making the whole role section safe to re-run.
 * @param {Function} sendFn - Receives tx overrides; returns the sent tx.
 * @param {Function} [checkDone] - Async predicate: true when the desired
 *   role state is already on-chain.
 * @returns {Promise<void>}
 */
async function sendRoleTx(sendFn, checkDone) {
  const [deployer] = await hre.ethers.getSigners();
  let priorityFee = 1000000000n;
  let base = 100000000000n;
  try {
    const fee = await hre.ethers.provider.getFeeData();
    if (fee.maxPriorityFeePerGas && fee.maxPriorityFeePerGas > 0n) {
      priorityFee = fee.maxPriorityFeePerGas;
    }
    base = fee.maxFeePerGas && fee.maxFeePerGas > 0n ? fee.maxFeePerGas : fee.gasPrice || 100000000000n;
  } catch (err) {
    console.log(`     [WARN] fee data fetch failed (${err.message.slice(0, 60)}) — using defaults`);
  }
  // Polygon public nodes routinely demand priority fees above reported values.
  if ((await hre.ethers.provider.getNetwork()).chainId === 137n && priorityFee < 30000000000n) {
    priorityFee = 30000000000n;
  }
  // Recomputed on every priorityFee change so maxFeePerGas always stays
  // above maxPriorityFeePerGas (an EIP-1559 tx is invalid otherwise).
  let maxFee = base * 2n + priorityFee;
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (checkDone && (await checkDone())) {
      console.log("     [OK] desired role state already on-chain");
      return;
    }
    const nonce = await hre.ethers.provider.getTransactionCount(deployer.address, "pending");
    try {
      const tx = await sendFn({ nonce, maxPriorityFeePerGas: priorityFee, maxFeePerGas: maxFee });
      await tx.wait();
      return;
    } catch (err) {
      const msg = err.message || "";
      // RPC-side flakiness: the tx may already be in flight/mined while the
      // node fails to serve its receipt ("Unknown block", "could not be
      // found"). Wait, then re-check the done-state before resending — this
      // exact class aborted the Ethereum mainnet deploy mid-run (GIV-774).
      if (msg.includes("Unknown block") || msg.includes("could not be found")) {
        console.log(`     [WARN] RPC lost track of the tx (${msg.slice(0, 50)}) — waiting 15s, then re-checking state...`);
        await new Promise((r) => setTimeout(r, 15000));
        continue;
      }
      if ((msg.includes("underpriced") || msg.includes("nonce too low")) && attempt < 4) {
        console.log(`     [RETRY ${attempt}/4] tx rejected (${msg.slice(0, 60)}) — re-checking state, bumping fees...`);
        await new Promise((r) => setTimeout(r, 5000));
        priorityFee = (priorityFee * 125n) / 100n;
        maxFee = base * 2n + priorityFee;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Verify a deployed contract on the block explorer, tolerating "already verified".
 * @param {string} address - Deployed contract address to verify.
 * @param {Array} [constructorArguments=[]] - Constructor arguments used at deploy time.
 * @returns {Promise<void>}
 */
async function verifyContract(address, constructorArguments = []) {
  try {
    await hre.run("verify:verify", {
      address,
      constructorArguments,
    });
    console.log(`[OK] Contract verified at ${address}`);
  } catch (error) {
    if (error.message.includes("already verified")) {
      console.log(`[OK] Contract already verified at ${address}`);
    } else {
      console.log(`[WARN] Verification failed: ${error.message}`);
    }
  }
}

/**
 * Universal deployment function for all supported networks
 * @returns {Promise<void>}
 */
async function main() {
  const networkName = hre.network.name;
  const chainConfig = CHAIN_CONFIG[networkName];

  if (!chainConfig) {
    throw new Error(
      `Unsupported network: ${networkName}. Supported: ${Object.keys(CHAIN_CONFIG).join(", ")}`,
    );
  }

  if (!chainConfig.isTestnet && process.env.ALLOW_LEGACY_MAINNET_DEPLOY !== "1") {
    throw new Error(
      `Refusing mainnet deploy on "${networkName}": scripts/deploy-universal.cjs deploys legacy V1 contracts ` +
        "(DurationDonation, PortfolioFunds, etc.). Set ALLOW_LEGACY_MAINNET_DEPLOY=1 only if you intentionally " +
        "need a legacy mainnet deploy.",
    );
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log(`Deploying to ${chainConfig.name}`);
  console.log(`${"=".repeat(60)}\n`);

  // Get deployer
  const [deployer] = await hre.ethers.getSigners();
  console.log("Deployer:", deployer.address);

  // Check balance
  const balance = await deployer.provider.getBalance(deployer.address);
  console.log(
    `Balance: ${hre.ethers.formatEther(balance)} ${chainConfig.nativeSymbol}`,
  );

  if (balance === 0n) {
    throw new Error(
      `Deployer has no ${chainConfig.nativeSymbol}. Fund the account first.`,
    );
  }

  // Get treasury / multi-sig address
  const treasuryAddress =
    process.env[chainConfig.treasuryEnvKey] || deployer.address;
  console.log(`Treasury: ${treasuryAddress}`);

  if (treasuryAddress === deployer.address) {
    console.log(
      "[WARN] Using deployer as treasury - update this for production!",
    );
  }

  // Admin key (MVP-SEC-04 Option A hardware wallet; or multisig post-MVP) for
  // timelock proposer/executor/canceller and DonationV3 pauser
  // (defaults to deployer for testnets).
  const adminAddress =
    process.env.ADMIN_ADDRESS || process.env.MULTISIG_ADDRESS || deployer.address;
  const multiSigAddress = adminAddress;
  console.log(`Admin / Multi-sig: ${adminAddress}`);

  const contracts = {};
  const timelocks = {};

  // 1. Deploy MockERC20 (testnet only)
  if (chainConfig.isTestnet) {
    console.log("\n[1/10] Deploying MockERC20...");
    const MockERC20 = await hre.ethers.getContractFactory("MockERC20");
    const mockToken = await MockERC20.deploy("Give Test Token", "GIVE");
    await mockToken.waitForDeployment();
    contracts.MockERC20 = { address: await mockToken.getAddress() };
    console.log(`[OK] MockERC20: ${contracts.MockERC20.address}`);
  } else {
    console.log("\n[1/10] Skipping MockERC20 (mainnet deployment)");
  }

  // 2. Deploy TimelockController — 72h (fund-holding contracts)
  console.log(`\n[2/10] Deploying TimelockController (${FUND_HOLDING_DELAY / 3600}h — fund-holding)...`);
  const TimelockController = await hre.ethers.getContractFactory("TimelockController");
  const timelock72h = await TimelockController.deploy(
    FUND_HOLDING_DELAY,
    [multiSigAddress], // proposers
    [multiSigAddress], // executors
    hre.ethers.ZeroAddress, // admin = address(0) → self-governing
  );
  await timelock72h.waitForDeployment();
  timelocks.fundHolding72h = await timelock72h.getAddress();
  console.log(`[OK] TimelockController (72h): ${timelocks.fundHolding72h}`);

  // 3. Deploy TimelockController — 24h (record-keeping contracts)
  console.log(`\n[3/10] Deploying TimelockController (${RECORD_KEEPING_DELAY / 3600}h — record-keeping)...`);
  const timelock24h = await TimelockController.deploy(
    RECORD_KEEPING_DELAY,
    [multiSigAddress], // proposers
    [multiSigAddress], // executors
    hre.ethers.ZeroAddress,
  );
  await timelock24h.waitForDeployment();
  timelocks.recordKeeping24h = await timelock24h.getAddress();
  console.log(`[OK] TimelockController (24h): ${timelocks.recordKeeping24h}`);

  // 4. Deploy CharityRegistry (non-upgradeable, owned by 72h timelock per MVP-SEC-04 / MVP-CHR-07)
  console.log("\n[4/10] Deploying CharityRegistry (non-upgradeable)...");
  const CharityRegistry = await hre.ethers.getContractFactory("CharityRegistry");
  const charityRegistry = await CharityRegistry.deploy(timelocks.fundHolding72h);
  await charityRegistry.waitForDeployment();
  const registryOwner = await charityRegistry.owner();
  if (registryOwner !== timelocks.fundHolding72h) {
    throw new Error(
      `Post-deploy assertion failed: CharityRegistry owner is ${registryOwner}, expected 72h timelock ${timelocks.fundHolding72h}`,
    );
  }
  console.log(`     [ASSERT] CharityRegistry.owner() == ${registryOwner} (72h timelock)`);
  contracts.CharityRegistry = { address: await charityRegistry.getAddress() };
  console.log(`[OK] CharityRegistry: ${contracts.CharityRegistry.address}`);
  console.log(`     Owner: ${timelocks.fundHolding72h} (72h timelock)`);

  // 5. Deploy DurationDonation proxy (deployer as temporary owner to wire registry)
  console.log("\n[5/10] Deploying DurationDonation (UUPS proxy)...");
  const DurationDonation = await hre.ethers.getContractFactory("DurationDonation");
  const donation = await hre.upgrades.deployProxy(
    DurationDonation,
    [treasuryAddress, deployer.address],
    { initializer: "initialize", kind: "uups" },
  );
  await donation.waitForDeployment();
  const donationFee = await donation.platformFeeRate();
  if (donationFee !== 50n) {
    throw new Error(`Post-deploy assertion failed: DurationDonation platformFeeRate is ${donationFee}, expected 50`);
  }
  console.log(`     [ASSERT] DurationDonation.platformFeeRate() == ${donationFee} (50 bps = 0.5%)`);
  const donationProxy = await donation.getAddress();
  const donationImpl = await getImplWithRetry(donationProxy);
  contracts.DurationDonation = { proxy: donationProxy, implementation: donationImpl };
  console.log(`[OK] DurationDonation proxy: ${donationProxy}`);
  console.log(`     Implementation: ${donationImpl}`);

  // Wire CharityRegistry into DurationDonation (set-once)
  console.log("     Wiring CharityRegistry into DurationDonation...");
  await sendRoleTx(
    (o) => donation.setCharityRegistry(contracts.CharityRegistry.address, o),
    async () => (await donation.charityRegistry()) !== hre.ethers.ZeroAddress,
  );
  console.log(`     [OK] CharityRegistry wired: ${contracts.CharityRegistry.address}`);

  // Stage-1 token config: initialize the allowlist + caps while the deployer is
  // still owner (initializeV2 is onlyOwner), before ownership moves to the timelock.
  // stage1TokenConfigFor refuses to deploy a chain with no reviewed config — an
  // empty tokenConfigs is deny-by-default and would accept no donations.
  console.log("     Initializing Stage-1 token config...");
  const stage1 = stage1TokenConfigFor(
    networkName,
    contracts.MockERC20 ? contracts.MockERC20.address : null,
  );
  await sendRoleTx(
    (o) => donation.initializeV2(stage1.tokens, stage1.configs, o),
    async () => {
      const tc = await donation.tokenConfigs(stage1.tokens[0]);
      return (
        tc.enabled === stage1.configs[0].enabled &&
        tc.perTxCap === stage1.configs[0].perTxCap &&
        tc.dailyCap === stage1.configs[0].dailyCap
      );
    },
  );
  console.log(`     [OK] Stage-1 token config initialized (${stage1.tokens.length} token(s))`);

  // Transfer DurationDonation ownership to 72h timelock
  console.log("     Transferring DurationDonation ownership to timelock...");
  await sendRoleTx(
    (o) => donation.transferOwnership(timelocks.fundHolding72h, o),
    async () => (await donation.owner()) === timelocks.fundHolding72h,
  );
  console.log(`     [OK] Ownership transferred to: ${timelocks.fundHolding72h}`);

  // 5b. Deploy DonationV3 (non-upgradeable V2 donation contract, owned by
  // the 72h timelock, with the Option A hardware-wallet admin key as pauser per
  // MVP-SEC-04 so pause()/unpause() execute immediately during an incident).
  console.log("\n[5b/10] Deploying DonationV3 (non-upgradeable, wired to CharityRegistry)...");
  const DonationV3 = await hre.ethers.getContractFactory("DonationV3");
  const donationV3 = await DonationV3.deploy(
    treasuryAddress,
    timelocks.fundHolding72h,
    adminAddress,
    contracts.CharityRegistry.address,
    stage1.tokens,
    stage1.configs,
  );
  await donationV3.waitForDeployment();
  const v3Owner = await donationV3.owner();
  if (v3Owner !== timelocks.fundHolding72h) {
    throw new Error(`Post-deploy assertion failed: DonationV3 owner is ${v3Owner}, expected ${timelocks.fundHolding72h}`);
  }
  console.log(`     [ASSERT] DonationV3.owner() == ${v3Owner} (72h timelock)`);
  const v3Pauser = await donationV3.pauser();
  if (v3Pauser !== adminAddress) {
    throw new Error(`Post-deploy assertion failed: DonationV3 pauser is ${v3Pauser}, expected ${adminAddress}`);
  }
  console.log(`     [ASSERT] DonationV3.pauser() == ${v3Pauser} (Option A admin key)`);
  const v3Fee = await donationV3.platformFeeRate();
  if (v3Fee !== 50n) {
    throw new Error(`Post-deploy assertion failed: DonationV3 platformFeeRate is ${v3Fee}, expected 50`);
  }
  console.log(`     [ASSERT] DonationV3.platformFeeRate() == ${v3Fee} (50 bps = 0.5%)`);
  contracts.DonationV3 = { address: await donationV3.getAddress() };
  console.log(`[OK] DonationV3: ${contracts.DonationV3.address}`);
  console.log(`     Owner: ${timelocks.fundHolding72h} (72h timelock)`);
  console.log(`     Pauser: ${adminAddress} (Option A admin key, instant pause/unpause)`);
  console.log(`     Stage-1 allowlist: ${stage1.tokens.length} token(s)`);
  console.log(`     CharityRegistry: ${contracts.CharityRegistry.address}`);

  // 6. Deploy PortfolioFunds proxy (fund-holding → 72h timelock as admin)
  console.log("\n[6/10] Deploying PortfolioFunds (UUPS proxy)...");
  const PortfolioFunds = await hre.ethers.getContractFactory("PortfolioFunds");
  const portfolio = await hre.upgrades.deployProxy(
    PortfolioFunds,
    [treasuryAddress, deployer.address], // deployer as initial admin to configure roles
    { initializer: "initialize", kind: "uups" },
  );
  await portfolio.waitForDeployment();
  const portfolioProxy = await portfolio.getAddress();
  const portfolioImpl = await getImplWithRetry(portfolioProxy);
  contracts.PortfolioFunds = { proxy: portfolioProxy, implementation: portfolioImpl };
  console.log(`[OK] PortfolioFunds proxy: ${portfolioProxy}`);
  console.log(`     Implementation: ${portfolioImpl}`);

  // Grant DEFAULT_ADMIN_ROLE to 72h timelock, then revoke from deployer
  const DEFAULT_ADMIN_ROLE = await portfolio.DEFAULT_ADMIN_ROLE();
  const ADMIN_ROLE = await portfolio.ADMIN_ROLE();
  const GOVERNANCE_ROLE = await portfolio.GOVERNANCE_ROLE();

  console.log("     Transferring admin roles to timelock...");
  await sendRoleTx(
    (o) => portfolio.grantRole(DEFAULT_ADMIN_ROLE, timelocks.fundHolding72h, o),
    () => portfolio.hasRole(DEFAULT_ADMIN_ROLE, timelocks.fundHolding72h),
  );
  await sendRoleTx(
    (o) => portfolio.grantRole(ADMIN_ROLE, timelocks.fundHolding72h, o),
    () => portfolio.hasRole(ADMIN_ROLE, timelocks.fundHolding72h),
  );
  await sendRoleTx(
    (o) => portfolio.grantRole(GOVERNANCE_ROLE, timelocks.fundHolding72h, o),
    () => portfolio.hasRole(GOVERNANCE_ROLE, timelocks.fundHolding72h),
  );
  await sendRoleTx(
    (o) => portfolio.revokeRole(GOVERNANCE_ROLE, deployer.address, o),
    async () => !(await portfolio.hasRole(GOVERNANCE_ROLE, deployer.address)),
  );
  await sendRoleTx(
    (o) => portfolio.revokeRole(ADMIN_ROLE, deployer.address, o),
    async () => !(await portfolio.hasRole(ADMIN_ROLE, deployer.address)),
  );
  await sendRoleTx(
    (o) => portfolio.revokeRole(DEFAULT_ADMIN_ROLE, deployer.address, o),
    async () => !(await portfolio.hasRole(DEFAULT_ADMIN_ROLE, deployer.address)),
  );
  console.log("     [OK] Roles transferred to timelock");

  // 7. Deploy CharityScheduledDistribution proxy (fund-holding → 72h timelock as owner)
  console.log("\n[7/10] Deploying CharityScheduledDistribution (UUPS proxy)...");
  const CharityScheduledDistribution = await hre.ethers.getContractFactory("CharityScheduledDistribution");
  const distribution = await hre.upgrades.deployProxy(
    CharityScheduledDistribution,
    [treasuryAddress, timelocks.fundHolding72h],
    { initializer: "initialize", kind: "uups" },
  );
  await distribution.waitForDeployment();
  const distributionProxy = await distribution.getAddress();
  const distributionImpl = await getImplWithRetry(distributionProxy);
  contracts.CharityScheduledDistribution = { proxy: distributionProxy, implementation: distributionImpl };
  console.log(`[OK] CharityScheduledDistribution proxy: ${distributionProxy}`);
  console.log(`     Implementation: ${distributionImpl}`);

  // 8. Deploy VolunteerVerification proxy (record-keeping → 24h timelock as owner)
  console.log("\n[8/10] Deploying VolunteerVerification (UUPS proxy)...");
  const VolunteerVerification = await hre.ethers.getContractFactory("VolunteerVerification");
  const verification = await hre.upgrades.deployProxy(
    VolunteerVerification,
    [timelocks.recordKeeping24h],
    { initializer: "initialize", kind: "uups" },
  );
  await verification.waitForDeployment();
  const verificationProxy = await verification.getAddress();
  const verificationImpl = await getImplWithRetry(verificationProxy);
  contracts.VolunteerVerification = { proxy: verificationProxy, implementation: verificationImpl };
  console.log(`[OK] VolunteerVerification proxy: ${verificationProxy}`);
  console.log(`     Implementation: ${verificationImpl}`);

  // 9. Deploy DistributionExecutor (not upgradeable — takes proxy address)
  console.log("\n[9/10] Deploying DistributionExecutor...");
  const DistributionExecutor = await hre.ethers.getContractFactory("DistributionExecutor");
  const executor = await DistributionExecutor.deploy(distributionProxy);
  await executor.waitForDeployment();
  contracts.DistributionExecutor = { address: await executor.getAddress() };
  console.log(`[OK] DistributionExecutor: ${contracts.DistributionExecutor.address}`);

  // 10. Deploy FiatDonationAttestation proxy (record-keeping → 24h timelock as admin)
  console.log("\n[10/10] Deploying FiatDonationAttestation (UUPS proxy)...");
  const chainId = (await hre.ethers.provider.getNetwork()).chainId;
  const FiatDonationAttestation = await hre.ethers.getContractFactory("FiatDonationAttestation");
  const fiatAttestation = await hre.upgrades.deployProxy(
    FiatDonationAttestation,
    [Number(chainId), deployer.address], // deployer as initial admin to configure roles
    { initializer: "initialize", kind: "uups" },
  );
  await fiatAttestation.waitForDeployment();
  const fiatAttestationProxy = await fiatAttestation.getAddress();
  const fiatAttestationImpl = await getImplWithRetry(fiatAttestationProxy);
  contracts.FiatDonationAttestation = { proxy: fiatAttestationProxy, implementation: fiatAttestationImpl };
  console.log(`[OK] FiatDonationAttestation proxy: ${fiatAttestationProxy}`);
  console.log(`     Implementation: ${fiatAttestationImpl}`);

  // Role constants computed locally: RPC static reads against a
  // just-deployed proxy returned empty data on Polygon (GIV-774).
  const FDA_DEFAULT_ADMIN_ROLE = hre.ethers.ZeroHash; // OZ: bytes32(0)
  const FDA_ADMIN_ROLE = hre.ethers.id("ADMIN_ROLE");
  const FDA_ATTESTER_ROLE = hre.ethers.id("ATTESTER_ROLE");

  // Grant ATTESTER_ROLE to bridge wallet (defaults to deployer for testnets)
  const attesterAddress = process.env.ATTESTER_ADDRESS || deployer.address;
  console.log(`     Attester (bridge wallet): ${attesterAddress}`);
  await sendRoleTx(
    (o) => fiatAttestation.grantRole(FDA_ATTESTER_ROLE, attesterAddress, o),
    () => fiatAttestation.hasRole(FDA_ATTESTER_ROLE, attesterAddress),
  );

  console.log("     Transferring admin roles to timelock...");
  await sendRoleTx(
    (o) => fiatAttestation.grantRole(FDA_DEFAULT_ADMIN_ROLE, timelocks.recordKeeping24h, o),
    () => fiatAttestation.hasRole(FDA_DEFAULT_ADMIN_ROLE, timelocks.recordKeeping24h),
  );
  await sendRoleTx(
    (o) => fiatAttestation.grantRole(FDA_ADMIN_ROLE, timelocks.recordKeeping24h, o),
    () => fiatAttestation.hasRole(FDA_ADMIN_ROLE, timelocks.recordKeeping24h),
  );
  await sendRoleTx(
    (o) => fiatAttestation.revokeRole(FDA_ADMIN_ROLE, deployer.address, o),
    async () => !(await fiatAttestation.hasRole(FDA_ADMIN_ROLE, deployer.address)),
  );
  await sendRoleTx(
    (o) => fiatAttestation.revokeRole(FDA_DEFAULT_ADMIN_ROLE, deployer.address, o),
    async () => !(await fiatAttestation.hasRole(FDA_DEFAULT_ADMIN_ROLE, deployer.address)),
  );
  console.log("     [OK] Roles transferred to timelock");

  // Save deployment info
  const deploymentInfo = {
    network: networkName,
    chainId: Number(chainId),
    deployer: deployer.address,
    treasury: treasuryAddress,
    admin: adminAddress,
    multiSig: multiSigAddress,
    timestamp: new Date().toISOString(),
    contracts,
    timelocks,
  };

  const deploymentPath = path.join(__dirname, "..", "deployments");
  if (!fs.existsSync(deploymentPath)) {
    fs.mkdirSync(deploymentPath, { recursive: true });
  }

  const deploymentFile = path.join(deploymentPath, `${networkName}.json`);
  fs.writeFileSync(deploymentFile, JSON.stringify(deploymentInfo, null, 2));
  console.log(`\n[OK] Deployment saved to: ${deploymentFile}`);

  // Update master addresses file
  const masterFile = path.join(deploymentPath, "addresses.json");
  let masterAddresses = {};
  if (fs.existsSync(masterFile)) {
    masterAddresses = JSON.parse(fs.readFileSync(masterFile, "utf8"));
  }
  masterAddresses[networkName] = deploymentInfo;
  fs.writeFileSync(masterFile, JSON.stringify(masterAddresses, null, 2));
  console.log(`[OK] Master addresses updated: ${masterFile}`);

  // Print summary
  console.log(`\n${"=".repeat(60)}`);
  console.log("DEPLOYMENT COMPLETE");
  console.log(`${"=".repeat(60)}`);
  console.log("\nContract Addresses (proxy where applicable):");
  for (const [name, info] of Object.entries(contracts)) {
    const addr = info.proxy || info.address;
    console.log(`  ${name}: ${addr}`);
    if (info.implementation) {
      console.log(`    impl: ${info.implementation}`);
    }
  }
  console.log("\nTimelock Addresses:");
  console.log(`  Fund-holding (72h): ${timelocks.fundHolding72h}`);
  console.log(`  Record-keeping (24h): ${timelocks.recordKeeping24h}`);

  // Print environment variables for webapp (always use proxy address)
  const envPrefix = networkName.toUpperCase().replace("SEPOLIA", "_SEPOLIA");
  console.log("\nEnvironment Variables for Webapp:");
  if (contracts.MockERC20) {
    console.log(`VITE_${envPrefix}_TOKEN_ADDRESS=${contracts.MockERC20.address}`);
  }
  console.log(`VITE_${envPrefix}_DONATION_ADDRESS=${contracts.DurationDonation.proxy}`);
  console.log(`VITE_${envPrefix}_DONATION_V3_ADDRESS=${contracts.DonationV3.address}`);
  console.log(`VITE_${envPrefix}_CHARITY_REGISTRY_ADDRESS=${contracts.CharityRegistry.address}`);
  console.log(`VITE_${envPrefix}_PORTFOLIO_ADDRESS=${contracts.PortfolioFunds.proxy}`);
  console.log(`VITE_${envPrefix}_VERIFICATION_ADDRESS=${contracts.VolunteerVerification.proxy}`);
  console.log(`VITE_${envPrefix}_DISTRIBUTION_ADDRESS=${contracts.CharityScheduledDistribution.proxy}`);
  console.log(`VITE_${envPrefix}_EXECUTOR_ADDRESS=${contracts.DistributionExecutor.address}`);
  console.log(`VITE_${envPrefix}_FIAT_ATTESTATION_ADDRESS=${contracts.FiatDonationAttestation.proxy}`);

  // Verify contracts if API key available
  // ETHERSCAN_API_KEY is the Etherscan V2 unified key that covers
  // Ethereum, Arbitrum, Polygon, and Avalanche via the chainid param.
  const hasApiKey =
    process.env.ETHERSCAN_API_KEY ||
    process.env.BASESCAN_API_KEY ||
    process.env.OPTIMISM_ETHERSCAN_API_KEY ||
    process.env.MOONSCAN_API_KEY;

  if (hasApiKey && networkName !== "hardhat") {
    console.log(
      `\n[INFO] Waiting 30s for ${chainConfig.explorerName} to index contracts...`,
    );
    await new Promise((r) => setTimeout(r, 30000));

    console.log("\nVerifying contracts...");

    if (contracts.MockERC20) {
      await verifyContract(contracts.MockERC20.address, ["Give Test Token", "GIVE"]);
    }
    // Verify timelock controllers
    await verifyContract(timelocks.fundHolding72h, [
      FUND_HOLDING_DELAY,
      [multiSigAddress],
      [multiSigAddress],
      hre.ethers.ZeroAddress,
    ]);
    await verifyContract(timelocks.recordKeeping24h, [
      RECORD_KEEPING_DELAY,
      [multiSigAddress],
      [multiSigAddress],
      hre.ethers.ZeroAddress,
    ]);
    // Verify CharityRegistry (non-upgradeable, constructor arg = timelock address)
    await verifyContract(contracts.CharityRegistry.address, [timelocks.fundHolding72h]);
    // Verify DonationV3 (non-upgradeable)
    await verifyContract(contracts.DonationV3.address, [
      treasuryAddress,
      timelocks.fundHolding72h,
      adminAddress,
      contracts.CharityRegistry.address,
      stage1.tokens,
      stage1.configs,
    ]);
    // Verify implementation contracts
    await verifyContract(contracts.DurationDonation.implementation, []);
    await verifyContract(contracts.PortfolioFunds.implementation, []);
    await verifyContract(contracts.CharityScheduledDistribution.implementation, []);
    await verifyContract(contracts.VolunteerVerification.implementation, []);
    await verifyContract(contracts.FiatDonationAttestation.implementation, []);
    // Verify DistributionExecutor
    await verifyContract(contracts.DistributionExecutor.address, [distributionProxy]);
  }
}

main().catch((error) => {
  console.error("\n[ERROR]", error);
  process.exitCode = 1;
});
