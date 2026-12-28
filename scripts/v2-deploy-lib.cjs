const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ethers } = require("ethers");
const { v2TestnetTokenConfigFor } = require("./stage1-token-config.cjs");

const FUND_HOLDING_DELAY = 72 * 60 * 60; // 259200 seconds
const MOCK18_NAME = "Give Test Token";
const MOCK18_SYMBOL = "GIVE";
const MOCK6_NAME = "Give Test USD";
const MOCK6_SYMBOL = "tUSDC";
const MOCK6_DECIMALS = 6;
const MOCK18_MINT_AMOUNT = ethers.parseUnits("100000", 18);
const MOCK6_MINT_AMOUNT = ethers.parseUnits("100000", 6);
const EXPECTED_FEE_RATE = 50n; // 0.5% (50 bps)
const POLYGON_MIN_TIP_WEI = 30000000000n; // 30 gwei
const DEFAULT_PRIORITY_FEE_WEI = 1000000000n; // 1 gwei
const DEFAULT_MAX_FEE_BASE_WEI = 100000000000n; // 100 gwei

// Allowed networks for V2 testnet deployment (six launch testnets + hardhat dry run).
const V2_TESTNET_CHAINS = {
  baseSepolia: {
    name: "Base Sepolia",
    chainId: 84532,
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.basescan.org",
    isDryRun: false,
  },
  optimismSepolia: {
    name: "Optimism Sepolia",
    chainId: 11155420,
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia-optimism.etherscan.io",
    isDryRun: false,
  },
  ethereumSepolia: {
    name: "Ethereum Sepolia",
    chainId: 11155111,
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.etherscan.io",
    isDryRun: false,
  },
  arbitrumSepolia: {
    name: "Arbitrum Sepolia",
    chainId: 421614,
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.arbiscan.io",
    isDryRun: false,
  },
  polygonAmoy: {
    name: "Polygon Amoy",
    chainId: 80002,
    nativeSymbol: "POL",
    explorerUrl: "https://amoy.polygonscan.com",
    isDryRun: false,
  },
  avalancheFuji: {
    name: "Avalanche Fuji",
    chainId: 43113,
    nativeSymbol: "AVAX",
    explorerUrl: "https://testnet.snowtrace.io",
    isDryRun: false,
  },
  hardhat: {
    name: "Hardhat Local",
    chainId: 31337,
    nativeSymbol: "ETH",
    explorerUrl: null,
    isDryRun: true,
  },
};

// Known testnet names excluded when collecting mainnet role addresses from deployments/.
const NON_MAINNET_NETWORKS = new Set([
  ...Object.keys(V2_TESTNET_CHAINS),
  "moonbase",
  "localhost",
]);

// Conservative per-step gas estimates for pre-flight balance checks
// (measured total on local hardhat dry run: 6,314,495 gas).
const STEP_GAS_ESTIMATES = {
  mock18Deploy: 700000n,
  mock6Deploy: 700000n,
  timelockDeploy: 1800000n,
  registryDeploy: 550000n,
  registerCharities: 100000n,
  deactivateCharityC: 50000n,
  transferRegistryOwnership: 50000n,
  donationV3Deploy: 2900000n,
  mintMock18: 90000n,
  mintMock6: 90000n,
};

const REQUIRED_ROLE_ENV_KEYS = {
  treasury: "TESTNET_TREASURY_ADDRESS",
  donor: "TESTNET_DONOR_ADDRESS",
  charityA: "TESTNET_CHARITY_A_ADDRESS",
  charityB: "TESTNET_CHARITY_B_ADDRESS",
  charityC: "TESTNET_CHARITY_C_ADDRESS",
};

const DEFAULT_DEPLOYMENTS_DIR = path.join(__dirname, "..", "deployments");
const DEFAULT_REPO_DIR = path.join(__dirname, "..");

/**
 * Verify that both the Hardhat network name and live RPC chainId belong to
 * the allowed V2 testnet set and match each other.
 * @param {string} networkName
 * @param {number|bigint} liveChainId
 * @returns {object} Chain metadata entry.
 */
function assertAllowedV2Network(networkName, liveChainId) {
  const chainMeta = V2_TESTNET_CHAINS[networkName];
  if (!chainMeta) {
    throw new Error(
      `Refusing to deploy on network "${networkName}". ` +
        `scripts/deploy-v2.cjs only allows: ${Object.keys(V2_TESTNET_CHAINS).join(", ")}.`,
    );
  }
  const numericChainId = Number(liveChainId);
  if (numericChainId !== chainMeta.chainId) {
    throw new Error(
      `Chain ID mismatch for network "${networkName}": expected ${chainMeta.chainId}, got ${numericChainId}.`,
    );
  }
  return chainMeta;
}

/**
 * Record an address provenance entry into a lowercase-keyed map.
 * @param {Map<string, string[]>} map
 * @param {unknown} value
 * @param {string} source
 */
function recordAddress(map, value, source) {
  if (typeof value !== "string" || !ethers.isAddress(value)) {
    return;
  }
  const normalized = value.toLowerCase();
  if (normalized === ethers.ZeroAddress) {
    return;
  }
  const existing = map.get(normalized) || [];
  if (!existing.includes(source)) {
    existing.push(source);
    map.set(normalized, existing);
  }
}

/**
 * Collect deployer, treasury, multiSig, admin, proposer, and executor addresses
 * recorded for mainnet deployments under `deployments/`.
 * @param {string} [deploymentsDir]
 * @returns {Map<string, string[]>} lowercase address -> list of sources
 */
function collectMainnetRoleAddresses(deploymentsDir = DEFAULT_DEPLOYMENTS_DIR) {
  const map = new Map();
  if (!fs.existsSync(deploymentsDir)) {
    return map;
  }

  const roleFields = ["deployer", "treasury", "multiSig", "admin"];

  const recordEntryRoles = (entry, sourceLabel) => {
    if (!entry || typeof entry !== "object") {
      return;
    }
    for (const field of roleFields) {
      recordAddress(map, entry[field], `${sourceLabel}.${field}`);
    }
    if (entry.roles && typeof entry.roles === "object") {
      for (const [roleKey, roleVal] of Object.entries(entry.roles)) {
        recordAddress(map, roleVal, `${sourceLabel}.roles.${roleKey}`);
      }
    }
    if (entry.v2 && typeof entry.v2 === "object") {
      recordEntryRoles(entry.v2, `${sourceLabel}.v2`);
    }
  };

  // 1. Scan addresses.json for non-testnet entries.
  const masterPath = path.join(deploymentsDir, "addresses.json");
  if (fs.existsSync(masterPath)) {
    const master = JSON.parse(fs.readFileSync(masterPath, "utf8"));
    for (const [netName, entry] of Object.entries(master)) {
      if (NON_MAINNET_NETWORKS.has(netName)) {
        continue;
      }
      recordEntryRoles(entry, `addresses.json:${netName}`);
    }
  }

  // 2. Scan per-network mainnet JSON files in deployments/.
  const files = fs.readdirSync(deploymentsDir);
  for (const file of files) {
    if (!file.endsWith(".json")) {
      continue;
    }
    if (
      file === "addresses.json" ||
      file.startsWith("upgrade-") ||
      file.endsWith("-proof.json") ||
      file.endsWith("-timelock-ops.json")
    ) {
      continue;
    }
    const netName = path.basename(file, ".json");
    if (NON_MAINNET_NETWORKS.has(netName)) {
      continue;
    }
    const fullPath = path.join(deploymentsDir, file);
    if (!fs.statSync(fullPath).isFile()) {
      continue;
    }
    const entry = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    recordEntryRoles(entry, file);
  }

  // 3. Scan upgrade-config.json mainnet proposer/executor entries.
  const upgradeConfigPath = path.join(deploymentsDir, "upgrade-config.json");
  if (fs.existsSync(upgradeConfigPath)) {
    const upgradeConfig = JSON.parse(fs.readFileSync(upgradeConfigPath, "utf8"));
    const chains = upgradeConfig.chains || {};
    for (const [netName, chainEntry] of Object.entries(chains)) {
      if (NON_MAINNET_NETWORKS.has(netName)) {
        continue;
      }
      recordAddress(map, chainEntry.proposer, `upgrade-config.json:${netName}.proposer`);
      recordAddress(map, chainEntry.executor, `upgrade-config.json:${netName}.executor`);
    }
  }

  return map;
}

/**
 * Validate all required V2 testnet role addresses before any transaction is sent.
 * Rejects missing, invalid, zero, duplicate, and mainnet-recorded addresses.
 * @param {object} rawRoles - { deployer, treasury, donor, charityA, charityB, charityC }
 * @param {string} [deploymentsDir]
 * @returns {{deployer: string, admin: string, treasury: string, donor: string, charityA: string, charityB: string, charityC: string}}
 */
function validateV2Roles(rawRoles, deploymentsDir = DEFAULT_DEPLOYMENTS_DIR) {
  const errors = [];
  const requiredKeys = ["deployer", "treasury", "donor", "charityA", "charityB", "charityC"];
  const normalized = {};
  const mainnetAddresses = collectMainnetRoleAddresses(deploymentsDir);

  for (const key of requiredKeys) {
    const raw = rawRoles ? rawRoles[key] : undefined;
    const envHint = REQUIRED_ROLE_ENV_KEYS[key] || "TESTNET_DEPLOYER_PRIVATE_KEY";
    if (typeof raw !== "string" || raw.trim() === "") {
      errors.push(`Missing required address for ${key} (${envHint}).`);
      continue;
    }
    const trimmed = raw.trim();
    if (!ethers.isAddress(trimmed)) {
      errors.push(`Invalid address for ${key} (${envHint}): "${trimmed}".`);
      continue;
    }
    const checksummed = ethers.getAddress(trimmed);
    if (checksummed === ethers.ZeroAddress) {
      errors.push(`Zero address is not allowed for ${key} (${envHint}).`);
      continue;
    }
    const mainnetSources = mainnetAddresses.get(checksummed.toLowerCase());
    if (mainnetSources && mainnetSources.length > 0) {
      errors.push(
        `Address for ${key} (${checksummed}) matches recorded mainnet role(s): ${mainnetSources.join(", ")}.`,
      );
      continue;
    }
    normalized[key] = checksummed;
  }

  // Enforce pairwise uniqueness across all valid role addresses.
  const seen = new Map();
  for (const key of requiredKeys) {
    const addr = normalized[key];
    if (!addr) {
      continue;
    }
    const lower = addr.toLowerCase();
    const prior = seen.get(lower);
    if (prior) {
      const note =
        (prior === "treasury" && key === "donor") || (prior === "donor" && key === "treasury")
          ? " (treasury must differ from donor so fee splits can be verified from balances)"
          : "";
      errors.push(`Duplicate address ${addr} used for both ${prior} and ${key}${note}.`);
    } else {
      seen.set(lower, key);
    }
  }

  if (errors.length > 0) {
    throw new Error(`V2 role validation failed:\n  - ${errors.join("\n  - ")}`);
  }

  return {
    deployer: normalized.deployer,
    admin: normalized.deployer,
    treasury: normalized.treasury,
    donor: normalized.donor,
    charityA: normalized.charityA,
    charityB: normalized.charityB,
    charityC: normalized.charityC,
  };
}

/**
 * Parse a `git status --porcelain` line into its repository-relative path(s).
 * @param {string} line
 * @returns {string[]}
 */
function parseGitStatusPaths(line) {
  const payload = line.slice(3).trim();
  if (!payload) {
    return [];
  }
  if (payload.includes(" -> ")) {
    return payload.split(" -> ").map((p) => p.trim());
  }
  return [payload];
}

/**
 * Read current git HEAD commit and (for live testnets) refuse dirty working trees.
 * When resuming an in-progress live deploy, only `deployments/v2/<network>.json`
 * is tolerated as dirty so mid-run resumes do not deadlock.
 * @param {string} repoDir
 * @param {string} networkName
 * @param {boolean} [hasInProgressRecord=false]
 * @returns {string} Git commit SHA (or "unknown" on dry-run failure).
 */
function assertCleanWorkingTreeForLiveDeploy(
  repoDir,
  networkName,
  hasInProgressRecord = false,
) {
  const chainMeta = V2_TESTNET_CHAINS[networkName];
  const isDryRun = Boolean(chainMeta && chainMeta.isDryRun);

  let gitCommit = "unknown";
  try {
    gitCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (!isDryRun) {
      throw new Error(`Unable to determine git commit for live deploy: ${err.message}`);
    }
    return gitCommit;
  }

  if (isDryRun) {
    return gitCommit;
  }

  const porcelain = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = porcelain
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return gitCommit;
  }

  const allowedResumePath = `deployments/v2/${networkName}.json`;
  const disallowed = [];
  for (const line of lines) {
    const paths = parseGitStatusPaths(line);
    const isAllowedResumeFile =
      hasInProgressRecord && paths.length === 1 && paths[0] === allowedResumePath;
    if (!isAllowedResumeFile) {
      disallowed.push(line);
    }
  }

  if (disallowed.length > 0) {
    throw new Error(
      `Refusing live V2 deploy on ${networkName} from a dirty working tree:\n  ` +
        disallowed.join("\n  ") +
        "\nCommit or stash changes before deploying.",
    );
  }

  return gitCommit;
}

/**
 * Determine fee overrides for a transaction, respecting Polygon/Amoy minimum tips
 * and legacy `gasPrice` network configs (such as baseSepolia).
 * @param {object} hre
 * @param {bigint} chainId
 * @param {bigint} [priorityFeeOverride]
 * @returns {Promise<{mode: "legacy"|"eip1559", overrides: object, effectiveGasPrice: bigint, priorityFee: bigint, baseFee: bigint}>}
 */
async function buildFeeOverrides(hre, chainId, priorityFeeOverride) {
  const configuredGasPrice =
    hre.network && hre.network.config && hre.network.config.gasPrice;
  if (configuredGasPrice && configuredGasPrice !== "auto") {
    const gasPrice = BigInt(configuredGasPrice);
    return {
      mode: "legacy",
      overrides: { gasPrice },
      effectiveGasPrice: gasPrice,
      priorityFee: gasPrice,
      baseFee: gasPrice,
    };
  }

  let priorityFee = priorityFeeOverride || DEFAULT_PRIORITY_FEE_WEI;
  let maxFeeFromNode = null;
  try {
    const fee = await hre.ethers.provider.getFeeData();
    if (!priorityFeeOverride && fee.maxPriorityFeePerGas && fee.maxPriorityFeePerGas > 0n) {
      priorityFee = fee.maxPriorityFeePerGas;
    }
    if (fee.maxFeePerGas && fee.maxFeePerGas > 0n) {
      // ethers v6 already computes maxFeePerGas as 2 * baseFee + maxPriorityFeePerGas.
      maxFeeFromNode = fee.maxFeePerGas;
    } else if (fee.gasPrice && fee.gasPrice > 0n) {
      maxFeeFromNode = fee.gasPrice * 2n;
    }
  } catch (err) {
    console.log(`     [WARN] fee data fetch failed (${err.message.slice(0, 60)}) — using defaults`);
  }

  // Polygon PoS (137) and Polygon Amoy (80002) nodes routinely demand >= 30 gwei tip.
  if ((chainId === 137n || chainId === 80002n) && priorityFee < POLYGON_MIN_TIP_WEI) {
    priorityFee = POLYGON_MIN_TIP_WEI;
  }

  if (maxFeeFromNode === null) {
    maxFeeFromNode = DEFAULT_MAX_FEE_BASE_WEI + priorityFee;
  }
  const minMaxFee = priorityFee * 2n;
  const maxFeePerGas = maxFeeFromNode > minMaxFee ? maxFeeFromNode : minMaxFee;
  return {
    mode: "eip1559",
    overrides: {
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
    },
    effectiveGasPrice: maxFeePerGas,
    priorityFee,
    baseFee: maxFeePerGas,
  };
}

/**
 * Send a state-changing transaction with explicit pending nonce, EIP-1559 / Polygon Amoy
 * fee handling, RPC flakiness recovery, and idempotent state checks.
 * @param {object} hre
 * @param {object} signer
 * @param {bigint} chainId
 * @param {Function} sendFn - Receives tx overrides; returns the sent tx.
 * @param {Function} [checkDone] - Async predicate: true when desired state is already on-chain.
 * @param {object} [opts]
 * @returns {Promise<object|null>} Confirmed receipt, or null if `checkDone` was already true.
 */
async function sendTxWithRetry(hre, signer, chainId, sendFn, checkDone, opts = {}) {
  const maxAttempts = opts.maxAttempts || 4;
  const retryDelayMs = opts.retryDelayMs !== undefined ? opts.retryDelayMs : 5000;
  const lostTxDelayMs = opts.lostTxDelayMs !== undefined ? opts.lostTxDelayMs : 15000;
  let priorityFee;
  let sentTxHash = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (checkDone && (await checkDone())) {
      console.log("     [OK] desired state already on-chain");
      return null;
    }

    if (sentTxHash) {
      const existingReceipt = await hre.ethers.provider.getTransactionReceipt(sentTxHash);
      if (existingReceipt && existingReceipt.status === 1) {
        return existingReceipt;
      }
    }

    const feePlan = await buildFeeOverrides(hre, chainId, priorityFee);
    priorityFee = feePlan.priorityFee;
    const nonce = await hre.ethers.provider.getTransactionCount(signer.address, "pending");

    try {
      const tx = await sendFn({ nonce, ...feePlan.overrides });
      sentTxHash = tx.hash;
      const receipt = await tx.wait();
      if (!receipt || receipt.status !== 1) {
        throw new Error(`Transaction reverted on-chain: ${tx.hash}`);
      }
      return receipt;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg.includes("Unknown block") || msg.includes("could not be found")) {
        console.log(
          `     [WARN] RPC lost track of tx (${msg.slice(0, 60)}) — waiting ${lostTxDelayMs / 1000}s and re-checking...`,
        );
        if (lostTxDelayMs > 0) {
          await new Promise((r) => setTimeout(r, lostTxDelayMs));
        }
        continue;
      }
      if ((msg.includes("underpriced") || msg.includes("nonce too low")) && attempt < maxAttempts) {
        console.log(
          `     [RETRY ${attempt}/${maxAttempts}] tx rejected (${msg.slice(0, 60)}) — re-checking state, bumping tip...`,
        );
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        priorityFee = (priorityFee * 125n) / 100n;
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Transaction failed after ${maxAttempts} attempts.`);
}

/**
 * Deploy a contract with explicit pending nonce, Polygon/Amoy tip handling,
 * and receipt polling if the RPC temporarily loses track of the tx.
 * @param {object} hre
 * @param {object} signer
 * @param {bigint} chainId
 * @param {string} contractName
 * @param {Array} args
 * @param {object} [opts]
 * @returns {Promise<{contract: object, address: string, deployTxHash: string, deployBlockNumber: number, gasUsed: string}>}
 */
async function deployContractWithRetry(hre, signer, chainId, contractName, args, opts = {}) {
  const maxAttempts = opts.maxAttempts || 4;
  const retryDelayMs = opts.retryDelayMs !== undefined ? opts.retryDelayMs : 5000;
  const lostTxDelayMs = opts.lostTxDelayMs !== undefined ? opts.lostTxDelayMs : 15000;
  const factory = await hre.ethers.getContractFactory(contractName, signer);
  let priorityFee;
  let lastDeployTxHash = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (lastDeployTxHash) {
      const existingReceipt = await hre.ethers.provider.getTransactionReceipt(lastDeployTxHash);
      if (existingReceipt && existingReceipt.status === 1 && existingReceipt.contractAddress) {
        const contract = factory.attach(existingReceipt.contractAddress);
        return {
          contract,
          address: ethers.getAddress(existingReceipt.contractAddress),
          deployTxHash: existingReceipt.hash,
          deployBlockNumber: Number(existingReceipt.blockNumber),
          gasUsed: existingReceipt.gasUsed.toString(),
        };
      }
    }

    const feePlan = await buildFeeOverrides(hre, chainId, priorityFee);
    priorityFee = feePlan.priorityFee;
    const nonce = await hre.ethers.provider.getTransactionCount(signer.address, "pending");

    try {
      const deployTx = await factory.getDeployTransaction(...args);
      const sentTx = await signer.sendTransaction({
        ...deployTx,
        nonce,
        ...feePlan.overrides,
      });
      lastDeployTxHash = sentTx.hash;
      const receipt = await sentTx.wait();
      if (!receipt || receipt.status !== 1 || !receipt.contractAddress) {
        throw new Error(`Contract deploy failed or reverted: ${sentTx.hash}`);
      }
      const address = ethers.getAddress(receipt.contractAddress);
      return {
        contract: factory.attach(address),
        address,
        deployTxHash: receipt.hash,
        deployBlockNumber: Number(receipt.blockNumber),
        gasUsed: receipt.gasUsed.toString(),
      };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg.includes("Unknown block") || msg.includes("could not be found")) {
        console.log(
          `     [WARN] RPC lost track of deploy tx (${msg.slice(0, 60)}) — waiting ${lostTxDelayMs / 1000}s...`,
        );
        if (lostTxDelayMs > 0) {
          await new Promise((r) => setTimeout(r, lostTxDelayMs));
        }
        continue;
      }
      if ((msg.includes("underpriced") || msg.includes("nonce too low")) && attempt < maxAttempts) {
        console.log(
          `     [RETRY ${attempt}/${maxAttempts}] deploy rejected (${msg.slice(0, 60)}) — bumping tip...`,
        );
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        priorityFee = (priorityFee * 125n) / 100n;
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Deploying ${contractName} failed after ${maxAttempts} attempts.`);
}

/**
 * Write a V2 deployment record to `deployments/v2/<network>.json`.
 * @param {string} recordPath
 * @param {object} record
 */
function saveV2Record(recordPath, record) {
  const dir = path.dirname(recordPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${recordPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmpPath, recordPath);
}

/**
 * Merge a completed V2 deployment record under `addresses.json[network].v2`
 * without altering any existing network entry or existing V1 keys.
 * @param {string} deploymentsDir
 * @param {string} networkName
 * @param {object} v2Record
 */
function mergeV2IntoAddresses(deploymentsDir, networkName, v2Record) {
  if (!v2Record || v2Record.status !== "complete") {
    throw new Error("Refusing to merge an incomplete V2 deployment record into addresses.json.");
  }
  const masterPath = path.join(deploymentsDir, "addresses.json");
  let master = {};
  if (fs.existsSync(masterPath)) {
    master = JSON.parse(fs.readFileSync(masterPath, "utf8"));
  }
  const existingEntry =
    master[networkName] && typeof master[networkName] === "object"
      ? master[networkName]
      : { network: networkName, chainId: v2Record.chainId };

  master[networkName] = {
    ...existingEntry,
    v2: v2Record,
  };

  fs.mkdirSync(deploymentsDir, { recursive: true });
  const tmpPath = `${masterPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(master, null, 2)}\n`);
  fs.renameSync(tmpPath, masterPath);
}

/**
 * Compute remaining conservative gas estimate from current checkpoint state.
 * @param {object} record
 * @returns {bigint}
 */
function estimateRemainingGas(record) {
  let total = 0n;
  if (!record.contracts.MockERC20) total += STEP_GAS_ESTIMATES.mock18Deploy;
  if (!record.contracts.MockERC20Decimals) total += STEP_GAS_ESTIMATES.mock6Deploy;
  if (!record.timelocks.fundHolding72h) total += STEP_GAS_ESTIMATES.timelockDeploy;
  if (!record.contracts.CharityRegistry) total += STEP_GAS_ESTIMATES.registryDeploy;
  if (!record.charities.registerTxHash) total += STEP_GAS_ESTIMATES.registerCharities;
  if (!record.charities.deactivateCharityCTxHash) total += STEP_GAS_ESTIMATES.deactivateCharityC;
  if (!record.charities.transferOwnershipTxHash) total += STEP_GAS_ESTIMATES.transferRegistryOwnership;
  if (!record.contracts.DonationV3) total += STEP_GAS_ESTIMATES.donationV3Deploy;
  if (!record.mintTxs.MockERC20) total += STEP_GAS_ESTIMATES.mintMock18;
  if (!record.mintTxs.MockERC20Decimals) total += STEP_GAS_ESTIMATES.mintMock6;
  return total;
}

/**
 * Ensure an existing resumed record matches the current network and role addresses.
 * @param {object} existing
 * @param {number} chainId
 * @param {object} roles
 */
function assertResumedRecordMatches(existing, chainId, roles) {
  if (existing.chainId !== chainId) {
    throw new Error(
      `Existing V2 record chainId (${existing.chainId}) does not match live chainId (${chainId}).`,
    );
  }
  for (const key of ["deployer", "admin", "treasury", "donor", "charityA", "charityB", "charityC"]) {
    const prev = existing.roles && existing.roles[key];
    if (prev && prev.toLowerCase() !== roles[key].toLowerCase()) {
      throw new Error(
        `Existing V2 record role "${key}" (${prev}) does not match current role (${roles[key]}). ` +
          "Resolve or archive the in-progress record before continuing.",
      );
    }
  }
}

/**
 * Sum stringified gasUsed entries in `record.gasUsed.steps`.
 * @param {object} steps
 * @returns {string}
 */
function sumGasSteps(steps) {
  let total = 0n;
  for (const value of Object.values(steps || {})) {
    if (value !== undefined && value !== null) {
      total += BigInt(value);
    }
  }
  return total.toString();
}

/**
 * Deploy (or resume) the V2 contract stack on an allowed testnet or local hardhat.
 * @param {object} hre
 * @param {object} options
 * @returns {Promise<object>} Final completed V2 deployment record.
 */
async function deployV2(hre, options = {}) {
  const networkName = hre.network.name;
  const networkInfo = await hre.ethers.provider.getNetwork();
  const chainIdBigInt = networkInfo.chainId;
  const chainId = Number(chainIdBigInt);
  const chainMeta = assertAllowedV2Network(networkName, chainId);

  const deploymentsDir = options.deploymentsDir || DEFAULT_DEPLOYMENTS_DIR;
  const mainnetCheckDir = options.mainnetCheckDir || deploymentsDir;
  const repoDir = options.repoDir || DEFAULT_REPO_DIR;
  const recordPath =
    options.recordPath || path.join(deploymentsDir, "v2", `${networkName}.json`);
  const skipAddressesMerge = Boolean(options.skipAddressesMerge);
  const afterStepHook = typeof options.afterStepHook === "function" ? options.afterStepHook : null;
  const retryOpts = options.retryOpts || {};

  const signers = await hre.ethers.getSigners();
  if (!signers || signers.length === 0) {
    throw new Error(
      `No signer configured for network "${networkName}". Set TESTNET_DEPLOYER_PRIVATE_KEY.`,
    );
  }
  const deployer = options.deployerSigner || signers[0];
  const rawRoles = {
    deployer: deployer.address,
    ...(options.roles || {}),
  };
  const roles = validateV2Roles(rawRoles, mainnetCheckDir);

  let record = null;
  let hasInProgressRecord = false;
  if (fs.existsSync(recordPath)) {
    const existing = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    if (existing.status === "complete") {
      throw new Error(
        `V2 deployment record at ${recordPath} is already complete. Refusing to overwrite.`,
      );
    }
    assertResumedRecordMatches(existing, chainId, roles);
    record = existing;
    hasInProgressRecord = true;
    console.log(`[RESUME] Resuming in-progress V2 deploy from ${recordPath}`);
  }

  const gitCommit = assertCleanWorkingTreeForLiveDeploy(
    repoDir,
    networkName,
    hasInProgressRecord,
  );

  if (!record) {
    record = {
      schemaVersion: 1,
      network: networkName,
      chainId,
      status: "in_progress",
      gitCommit,
      startedAt: new Date().toISOString(),
      completedAt: null,
      roles,
      contracts: {},
      timelocks: {},
      charities: {
        A: { address: roles.charityA, targetState: "active" },
        B: { address: roles.charityB, targetState: "unregistered" },
        C: { address: roles.charityC, targetState: "inactive" },
        registerTxHash: null,
        registerBlockNumber: null,
        deactivateCharityCTxHash: null,
        deactivateCharityCBlockNumber: null,
        transferOwnershipTxHash: null,
        transferOwnershipBlockNumber: null,
      },
      mintTxs: {},
      tokenConfig: null,
      gasUsed: {
        steps: {},
        total: "0",
      },
    };
  } else {
    record.gitCommit = gitCommit;
    record.gasUsed = record.gasUsed || { steps: {}, total: "0" };
    record.gasUsed.steps = record.gasUsed.steps || {};
    record.mintTxs = record.mintTxs || {};
    record.charities = record.charities || {
      A: { address: roles.charityA, targetState: "active" },
      B: { address: roles.charityB, targetState: "unregistered" },
      C: { address: roles.charityC, targetState: "inactive" },
    };
  }

  // Pre-flight summary and balance check before first transaction.
  const balance = await hre.ethers.provider.getBalance(deployer.address);
  const feePlan = await buildFeeOverrides(hre, chainIdBigInt);
  const estimatedGas = estimateRemainingGas(record);
  const estimatedCost = estimatedGas * feePlan.effectiveGasPrice;

  console.log(`\n${"=".repeat(60)}`);
  console.log(`V2 Testnet Deploy — ${chainMeta.name} (${networkName}, chainId ${chainId})`);
  console.log(`${"=".repeat(60)}`);
  console.log(`Git commit : ${gitCommit}`);
  console.log(`Deployer   : ${roles.deployer}`);
  console.log(`Admin      : ${roles.admin}`);
  console.log(`Treasury   : ${roles.treasury}`);
  console.log(`Donor      : ${roles.donor}`);
  console.log(`Charity A  : ${roles.charityA} (seeded active)`);
  console.log(`Charity B  : ${roles.charityB} (unregistered; register later via 72h timelock)`);
  console.log(`Charity C  : ${roles.charityC} (seeded then deactivated before handoff)`);
  console.log(`Est. gas   : ${estimatedGas.toString()} units`);
  console.log(
    `Est. cost  : ${ethers.formatEther(estimatedCost)} ${chainMeta.nativeSymbol} (at ${ethers.formatUnits(feePlan.effectiveGasPrice, "gwei")} gwei)`,
  );
  console.log(`Balance    : ${ethers.formatEther(balance)} ${chainMeta.nativeSymbol}`);
  console.log(`Record     : ${recordPath}`);

  if (balance < estimatedCost) {
    throw new Error(
      `Insufficient ${chainMeta.nativeSymbol} balance on ${networkName}: ` +
        `need ~${ethers.formatEther(estimatedCost)}, have ${ethers.formatEther(balance)}.`,
    );
  }

  const checkpoint = async (stepName) => {
    record.gasUsed.total = sumGasSteps(record.gasUsed.steps);
    record.updatedAt = new Date().toISOString();
    saveV2Record(recordPath, record);
    if (afterStepHook) {
      await afterStepHook(stepName, record);
    }
  };

  // Step 1: Deploy 18-decimal MockERC20
  let mock18;
  const mock18Factory = await hre.ethers.getContractFactory("MockERC20", deployer);
  if (
    record.contracts.MockERC20 &&
    (await hre.ethers.provider.getCode(record.contracts.MockERC20.address)) !== "0x"
  ) {
    mock18 = mock18Factory.attach(record.contracts.MockERC20.address);
    const dec18 = await mock18.decimals();
    if (dec18 !== 18n) {
      throw new Error(`Recorded MockERC20 has decimals=${dec18}, expected 18.`);
    }
    console.log(`\n[1/8] MockERC20 already deployed: ${record.contracts.MockERC20.address}`);
  } else {
    console.log("\n[1/8] Deploying MockERC20 (18 decimals)...");
    const res = await deployContractWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      "MockERC20",
      [MOCK18_NAME, MOCK18_SYMBOL],
      retryOpts,
    );
    mock18 = res.contract;
    record.contracts.MockERC20 = {
      address: res.address,
      name: MOCK18_NAME,
      symbol: MOCK18_SYMBOL,
      decimals: 18,
      deployTxHash: res.deployTxHash,
      deployBlockNumber: res.deployBlockNumber,
      constructorArgs: [MOCK18_NAME, MOCK18_SYMBOL],
    };
    record.gasUsed.steps.mock18Deploy = res.gasUsed;
    console.log(`[OK] MockERC20: ${res.address} (block ${res.deployBlockNumber}, gas ${res.gasUsed})`);
    await checkpoint("mock18Deploy");
  }

  // Step 2: Deploy 6-decimal MockERC20Decimals
  let mock6;
  const mock6Factory = await hre.ethers.getContractFactory("MockERC20Decimals", deployer);
  if (
    record.contracts.MockERC20Decimals &&
    (await hre.ethers.provider.getCode(record.contracts.MockERC20Decimals.address)) !== "0x"
  ) {
    mock6 = mock6Factory.attach(record.contracts.MockERC20Decimals.address);
    const dec6 = await mock6.decimals();
    if (dec6 !== BigInt(MOCK6_DECIMALS)) {
      throw new Error(`Recorded MockERC20Decimals has decimals=${dec6}, expected ${MOCK6_DECIMALS}.`);
    }
    console.log(`[2/8] MockERC20Decimals already deployed: ${record.contracts.MockERC20Decimals.address}`);
  } else {
    console.log("\n[2/8] Deploying MockERC20Decimals (6 decimals)...");
    const res = await deployContractWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      "MockERC20Decimals",
      [MOCK6_NAME, MOCK6_SYMBOL, MOCK6_DECIMALS],
      retryOpts,
    );
    mock6 = res.contract;
    record.contracts.MockERC20Decimals = {
      address: res.address,
      name: MOCK6_NAME,
      symbol: MOCK6_SYMBOL,
      decimals: MOCK6_DECIMALS,
      deployTxHash: res.deployTxHash,
      deployBlockNumber: res.deployBlockNumber,
      constructorArgs: [MOCK6_NAME, MOCK6_SYMBOL, MOCK6_DECIMALS],
    };
    record.gasUsed.steps.mock6Deploy = res.gasUsed;
    console.log(`[OK] MockERC20Decimals: ${res.address} (block ${res.deployBlockNumber}, gas ${res.gasUsed})`);
    await checkpoint("mock6Deploy");
  }

  // Step 3: Deploy 72h TimelockController
  const timelockFactory = await hre.ethers.getContractFactory("TimelockController", deployer);
  let timelockAddr = record.timelocks.fundHolding72h;
  if (timelockAddr && (await hre.ethers.provider.getCode(timelockAddr)) !== "0x") {
    const existingTl = timelockFactory.attach(timelockAddr);
    const minDelay = await existingTl.getMinDelay();
    if (minDelay !== BigInt(FUND_HOLDING_DELAY)) {
      throw new Error(`Recorded TimelockController has minDelay=${minDelay}, expected ${FUND_HOLDING_DELAY}.`);
    }
    console.log(`[3/8] TimelockController (72h) already deployed: ${timelockAddr}`);
  } else {
    console.log("\n[3/8] Deploying TimelockController (72h / 259200s)...");
    const res = await deployContractWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      "TimelockController",
      [FUND_HOLDING_DELAY, [roles.admin], [roles.admin], ethers.ZeroAddress],
      retryOpts,
    );
    timelockAddr = res.address;
    record.timelocks.fundHolding72h = res.address;
    record.timelocks.fundHolding72hDelay = FUND_HOLDING_DELAY;
    record.timelocks.fundHolding72hDeployTxHash = res.deployTxHash;
    record.timelocks.fundHolding72hDeployBlockNumber = res.deployBlockNumber;
    record.timelocks.fundHolding72hConstructorArgs = [
      FUND_HOLDING_DELAY,
      [roles.admin],
      [roles.admin],
      ethers.ZeroAddress,
    ];
    record.gasUsed.steps.timelockDeploy = res.gasUsed;
    console.log(`[OK] TimelockController (72h): ${res.address} (block ${res.deployBlockNumber}, gas ${res.gasUsed})`);
    await checkpoint("timelockDeploy");
  }

  // Step 4: Deploy CharityRegistry (temporarily owned by deployer for seeding)
  const registryFactory = await hre.ethers.getContractFactory("CharityRegistry", deployer);
  let registry;
  if (
    record.contracts.CharityRegistry &&
    (await hre.ethers.provider.getCode(record.contracts.CharityRegistry.address)) !== "0x"
  ) {
    registry = registryFactory.attach(record.contracts.CharityRegistry.address);
    console.log(`[4/8] CharityRegistry already deployed: ${record.contracts.CharityRegistry.address}`);
  } else {
    console.log("\n[4/8] Deploying CharityRegistry (initial owner = deployer)...");
    const res = await deployContractWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      "CharityRegistry",
      [roles.deployer],
      retryOpts,
    );
    registry = res.contract;
    record.contracts.CharityRegistry = {
      address: res.address,
      initialOwner: roles.deployer,
      ownerAfterHandoff: timelockAddr,
      deployTxHash: res.deployTxHash,
      deployBlockNumber: res.deployBlockNumber,
      constructorArgs: [roles.deployer],
    };
    record.gasUsed.steps.registryDeploy = res.gasUsed;
    console.log(`[OK] CharityRegistry: ${res.address} (block ${res.deployBlockNumber}, gas ${res.gasUsed})`);
    await checkpoint("registryDeploy");
  }

  // Step 5a: Register charities A and C
  const aReg = await registry.isRegistered(roles.charityA);
  const cReg = await registry.isRegistered(roles.charityC);
  if (aReg && cReg) {
    console.log("[5a/8] Charities A and C already registered.");
  } else {
    const regOwner = await registry.owner();
    if (regOwner.toLowerCase() !== roles.deployer.toLowerCase()) {
      throw new Error(
        `CharityRegistry is owned by ${regOwner}, not deployer ${roles.deployer}, ` +
          "but charities A and C are not both registered.",
      );
    }
    console.log("\n[5a/8] Registering charities A and C...");
    const receipt = await sendTxWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      (o) => registry.registerCharities([roles.charityA, roles.charityC], o),
      async () =>
        (await registry.isRegistered(roles.charityA)) &&
        (await registry.isRegistered(roles.charityC)),
      retryOpts,
    );
    if (receipt) {
      record.charities.registerTxHash = receipt.hash;
      record.charities.registerBlockNumber = Number(receipt.blockNumber);
      record.gasUsed.steps.registerCharities = receipt.gasUsed.toString();
      console.log(`[OK] Registered A & C (tx ${receipt.hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
    }
    await checkpoint("registerCharities");
  }

  // Step 5b: Deactivate charity C before timelock handoff
  const cActive = await registry.isActive(roles.charityC);
  if (!cActive && (await registry.isRegistered(roles.charityC))) {
    console.log("[5b/8] Charity C already deactivated.");
  } else {
    const regOwner = await registry.owner();
    if (regOwner.toLowerCase() !== roles.deployer.toLowerCase()) {
      throw new Error(
        `CharityRegistry is owned by ${regOwner}, not deployer ${roles.deployer}, ` +
          "but charity C is still active.",
      );
    }
    console.log("\n[5b/8] Deactivating charity C...");
    const receipt = await sendTxWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      (o) => registry.updateCharityStatus(roles.charityC, false, o),
      async () =>
        (await registry.isRegistered(roles.charityC)) &&
        !(await registry.isActive(roles.charityC)),
      retryOpts,
    );
    if (receipt) {
      record.charities.deactivateCharityCTxHash = receipt.hash;
      record.charities.deactivateCharityCBlockNumber = Number(receipt.blockNumber);
      record.gasUsed.steps.deactivateCharityC = receipt.gasUsed.toString();
      console.log(`[OK] Deactivated C (tx ${receipt.hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
    }
    await checkpoint("deactivateCharityC");
  }

  // Step 6: Transfer CharityRegistry ownership to 72h timelock and ASSERT it
  const currentRegistryOwner = await registry.owner();
  let ownershipTransferredNow = false;
  if (currentRegistryOwner.toLowerCase() === timelockAddr.toLowerCase()) {
    console.log(`[6/8] CharityRegistry ownership already transferred to timelock ${timelockAddr}.`);
  } else {
    console.log(`\n[6/8] Transferring CharityRegistry ownership to 72h timelock ${timelockAddr}...`);
    const receipt = await sendTxWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      (o) => registry.transferOwnership(timelockAddr, o),
      async () => (await registry.owner()).toLowerCase() === timelockAddr.toLowerCase(),
      retryOpts,
    );
    if (receipt) {
      record.charities.transferOwnershipTxHash = receipt.hash;
      record.charities.transferOwnershipBlockNumber = Number(receipt.blockNumber);
      record.gasUsed.steps.transferRegistryOwnership = receipt.gasUsed.toString();
      ownershipTransferredNow = true;
      console.log(
        `[OK] Transferred ownership (tx ${receipt.hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed})`,
      );
    }
  }
  const verifiedRegistryOwner = await registry.owner();
  if (verifiedRegistryOwner.toLowerCase() !== timelockAddr.toLowerCase()) {
    record.status = "in_progress";
    saveV2Record(recordPath, record);
    throw new Error(
      `CRITICAL: CharityRegistry.owner() is ${verifiedRegistryOwner}, expected 72h timelock ${timelockAddr}. ` +
        "Stopping without marking deployment complete.",
    );
  }
  if (ownershipTransferredNow) {
    await checkpoint("transferRegistryOwnership");
  }

  // Step 7: Deploy DonationV3 with V2 testnet token config
  const tokenConfigResolved = v2TestnetTokenConfigFor(
    networkName,
    record.contracts.MockERC20.address,
    record.contracts.MockERC20Decimals.address,
  );
  record.tokenConfig = tokenConfigResolved.summary;

  const donationV3Factory = await hre.ethers.getContractFactory("DonationV3", deployer);
  let donationV3;
  if (
    record.contracts.DonationV3 &&
    (await hre.ethers.provider.getCode(record.contracts.DonationV3.address)) !== "0x"
  ) {
    donationV3 = donationV3Factory.attach(record.contracts.DonationV3.address);
    console.log(`[7/8] DonationV3 already deployed: ${record.contracts.DonationV3.address}`);
  } else {
    console.log("\n[7/8] Deploying DonationV3 (non-upgradeable, owner = 72h timelock, pauser = admin)...");
    const constructorArgs = [
      roles.treasury,
      timelockAddr,
      roles.admin,
      record.contracts.CharityRegistry.address,
      tokenConfigResolved.tokens,
      tokenConfigResolved.configs,
    ];
    const res = await deployContractWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      "DonationV3",
      constructorArgs,
      retryOpts,
    );
    donationV3 = res.contract;
    record.contracts.DonationV3 = {
      address: res.address,
      deployTxHash: res.deployTxHash,
      deployBlockNumber: res.deployBlockNumber,
      owner: timelockAddr,
      pauser: roles.admin,
      treasury: roles.treasury,
      charityRegistry: record.contracts.CharityRegistry.address,
    };
    record.gasUsed.steps.donationV3Deploy = res.gasUsed;
    console.log(`[OK] DonationV3: ${res.address} (block ${res.deployBlockNumber}, gas ${res.gasUsed})`);
    await checkpoint("donationV3Deploy");
  }

  // Assert core DonationV3 state before minting.
  const v3Owner = await donationV3.owner();
  const v3Pauser = await donationV3.pauser();
  const v3Treasury = await donationV3.giveProtocolTreasury();
  const v3Registry = await donationV3.charityRegistry();
  const v3Fee = await donationV3.platformFeeRate();
  if (v3Owner.toLowerCase() !== timelockAddr.toLowerCase()) {
    throw new Error(`DonationV3.owner() mismatch: got ${v3Owner}, expected ${timelockAddr}`);
  }
  if (v3Pauser.toLowerCase() !== roles.admin.toLowerCase()) {
    throw new Error(`DonationV3.pauser() mismatch: got ${v3Pauser}, expected ${roles.admin}`);
  }
  if (v3Treasury.toLowerCase() !== roles.treasury.toLowerCase()) {
    throw new Error(`DonationV3.giveProtocolTreasury() mismatch: got ${v3Treasury}, expected ${roles.treasury}`);
  }
  if (v3Registry.toLowerCase() !== record.contracts.CharityRegistry.address.toLowerCase()) {
    throw new Error(
      `DonationV3.charityRegistry() mismatch: got ${v3Registry}, expected ${record.contracts.CharityRegistry.address}`,
    );
  }
  if (v3Fee !== EXPECTED_FEE_RATE) {
    throw new Error(`DonationV3.platformFeeRate() mismatch: got ${v3Fee}, expected ${EXPECTED_FEE_RATE}`);
  }

  // Step 8a: Mint 18-decimal mock tokens to donor
  const donorBal18 = await mock18.balanceOf(roles.donor);
  if (record.mintTxs.MockERC20 && donorBal18 >= MOCK18_MINT_AMOUNT) {
    console.log(`[8a/8] MockERC20 already minted to donor (${ethers.formatUnits(donorBal18, 18)} GIVE).`);
  } else if (donorBal18 >= MOCK18_MINT_AMOUNT) {
    console.log(`[8a/8] Donor already holds ${ethers.formatUnits(donorBal18, 18)} GIVE.`);
  } else {
    console.log(`\n[8a/8] Minting ${ethers.formatUnits(MOCK18_MINT_AMOUNT, 18)} GIVE to donor...`);
    const receipt = await sendTxWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      (o) => mock18.mint(roles.donor, MOCK18_MINT_AMOUNT, o),
      async () => (await mock18.balanceOf(roles.donor)) >= MOCK18_MINT_AMOUNT,
      retryOpts,
    );
    if (receipt) {
      record.mintTxs.MockERC20 = {
        txHash: receipt.hash,
        blockNumber: Number(receipt.blockNumber),
        to: roles.donor,
        amountWei: MOCK18_MINT_AMOUNT.toString(),
      };
      record.gasUsed.steps.mintMock18 = receipt.gasUsed.toString();
      console.log(`[OK] Minted GIVE (tx ${receipt.hash}, gas ${receipt.gasUsed})`);
    }
    await checkpoint("mintMock18");
  }

  // Step 8b: Mint 6-decimal mock tokens to donor
  const donorBal6 = await mock6.balanceOf(roles.donor);
  if (record.mintTxs.MockERC20Decimals && donorBal6 >= MOCK6_MINT_AMOUNT) {
    console.log(`[8b/8] MockERC20Decimals already minted to donor (${ethers.formatUnits(donorBal6, 6)} tUSDC).`);
  } else if (donorBal6 >= MOCK6_MINT_AMOUNT) {
    console.log(`[8b/8] Donor already holds ${ethers.formatUnits(donorBal6, 6)} tUSDC.`);
  } else {
    console.log(`\n[8b/8] Minting ${ethers.formatUnits(MOCK6_MINT_AMOUNT, 6)} tUSDC to donor...`);
    const receipt = await sendTxWithRetry(
      hre,
      deployer,
      chainIdBigInt,
      (o) => mock6.mint(roles.donor, MOCK6_MINT_AMOUNT, o),
      async () => (await mock6.balanceOf(roles.donor)) >= MOCK6_MINT_AMOUNT,
      retryOpts,
    );
    if (receipt) {
      record.mintTxs.MockERC20Decimals = {
        txHash: receipt.hash,
        blockNumber: Number(receipt.blockNumber),
        to: roles.donor,
        amountWei: MOCK6_MINT_AMOUNT.toString(),
      };
      record.gasUsed.steps.mintMock6 = receipt.gasUsed.toString();
      console.log(`[OK] Minted tUSDC (tx ${receipt.hash}, gas ${receipt.gasUsed})`);
    }
  }

  // Final safety assertions before marking complete
  if ((await registry.owner()).toLowerCase() !== timelockAddr.toLowerCase()) {
    throw new Error("Final assertion failed: CharityRegistry is not owned by the 72h timelock.");
  }
  if ((await donationV3.owner()).toLowerCase() !== timelockAddr.toLowerCase()) {
    throw new Error("Final assertion failed: DonationV3 is not owned by the 72h timelock.");
  }
  if ((await donationV3.pauser()).toLowerCase() !== roles.admin.toLowerCase()) {
    throw new Error("Final assertion failed: DonationV3 pauser is not admin.");
  }
  if ((await donationV3.platformFeeRate()) !== EXPECTED_FEE_RATE) {
    throw new Error("Final assertion failed: DonationV3 platformFeeRate != 50.");
  }

  record.status = "complete";
  record.completedAt = new Date().toISOString();
  record.gasUsed.total = sumGasSteps(record.gasUsed.steps);
  saveV2Record(recordPath, record);

  if (!skipAddressesMerge) {
    mergeV2IntoAddresses(deploymentsDir, networkName, record);
    console.log(`[OK] Merged V2 record into ${path.join(deploymentsDir, "addresses.json")} (${networkName}.v2)`);
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log(`V2 DEPLOYMENT COMPLETE — ${chainMeta.name}`);
  console.log(`${"=".repeat(60)}`);
  console.log(`  MockERC20 (18dp)     : ${record.contracts.MockERC20.address}`);
  console.log(`  MockERC20Decimals(6) : ${record.contracts.MockERC20Decimals.address}`);
  console.log(`  TimelockController   : ${record.timelocks.fundHolding72h}`);
  console.log(`  CharityRegistry      : ${record.contracts.CharityRegistry.address}`);
  console.log(`  DonationV3           : ${record.contracts.DonationV3.address}`);
  console.log(`  Total gas used       : ${record.gasUsed.total}`);
  console.log(`  Record written to    : ${recordPath}`);

  return record;
}

module.exports = {
  FUND_HOLDING_DELAY,
  MOCK18_NAME,
  MOCK18_SYMBOL,
  MOCK6_NAME,
  MOCK6_SYMBOL,
  MOCK6_DECIMALS,
  MOCK18_MINT_AMOUNT,
  MOCK6_MINT_AMOUNT,
  EXPECTED_FEE_RATE,
  POLYGON_MIN_TIP_WEI,
  V2_TESTNET_CHAINS,
  NON_MAINNET_NETWORKS,
  STEP_GAS_ESTIMATES,
  REQUIRED_ROLE_ENV_KEYS,
  assertAllowedV2Network,
  collectMainnetRoleAddresses,
  validateV2Roles,
  assertCleanWorkingTreeForLiveDeploy,
  buildFeeOverrides,
  sendTxWithRetry,
  deployContractWithRetry,
  saveV2Record,
  mergeV2IntoAddresses,
  estimateRemainingGas,
  sumGasSteps,
  deployV2,
};
