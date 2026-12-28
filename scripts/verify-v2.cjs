/**
 * Verify all contracts recorded in deployments/v2/<network>.json.
 *
 * Uses Etherscan V2 (single API key) for Base Sepolia, Optimism Sepolia,
 * Ethereum Sepolia, Arbitrum Sepolia, and Polygon Amoy.
 * Routes Avalanche Fuji (chainId 43113) to Routescan (testnet.snowtrace.io)
 * because Etherscan V2 returns HTTP 502 for chainId 43113.
 *
 * Exits non-zero if any contract fails verification or is skipped.
 *
 * Usage:
 *   npm run verify:v2:base-sepolia
 */
const hre = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const { v2TestnetTokenConfigFor } = require("./stage1-token-config.cjs");
const { FUND_HOLDING_DELAY, assertAllowedV2Network } = require("./v2-deploy-lib.cjs");

const DEPLOYMENTS_DIR = path.join(__dirname, "..", "deployments");
const AVALANCHE_FUJI_CHAIN_ID = 43113;

/**
 * Build the ordered list of verification targets and exact constructor args
 * from a completed V2 deployment record.
 * Note: CharityRegistry was deployed with `roles.deployer` as initialOwner
 * before ownership was transferred to the 72h timelock; DonationV3 was
 * deployed with the timelock as owner and `roles.admin` as pauser.
 * @param {object} record
 * @returns {Array<{name: string, address: string, contract: string, constructorArguments: Array}>}
 */
function buildV2VerifyTargets(record) {
  if (!record || record.status !== "complete") {
    throw new Error("Cannot verify an incomplete V2 deployment record.");
  }
  const mock18 = record.contracts.MockERC20;
  const mock6 = record.contracts.MockERC20Decimals;
  const registry = record.contracts.CharityRegistry;
  const donationV3 = record.contracts.DonationV3;
  const timelockAddr = record.timelocks.fundHolding72h;

  const tokenCfg = v2TestnetTokenConfigFor(record.network, mock18.address, mock6.address);

  return [
    {
      name: "MockERC20",
      address: mock18.address,
      contract: "contracts/MockERC20.sol:MockERC20",
      constructorArguments: mock18.constructorArgs || ["Give Test Token", "GIVE"],
    },
    {
      name: "MockERC20Decimals",
      address: mock6.address,
      contract: "contracts/test/MockERC20Decimals.sol:MockERC20Decimals",
      constructorArguments: mock6.constructorArgs || ["Give Test USD", "tUSDC", 6],
    },
    {
      name: "TimelockController (72h)",
      address: timelockAddr,
      contract: "@openzeppelin/contracts/governance/TimelockController.sol:TimelockController",
      constructorArguments: record.timelocks.fundHolding72hConstructorArgs || [
        FUND_HOLDING_DELAY,
        [record.roles.admin],
        [record.roles.admin],
        ethers.ZeroAddress,
      ],
    },
    {
      name: "CharityRegistry",
      address: registry.address,
      contract: "contracts/CharityRegistry.sol:CharityRegistry",
      constructorArguments: registry.constructorArgs || [record.roles.deployer],
    },
    {
      name: "DonationV3",
      address: donationV3.address,
      contract: "contracts/DonationV3.sol:DonationV3",
      constructorArguments: [
        record.roles.treasury,
        timelockAddr,
        record.roles.admin,
        registry.address,
        tokenCfg.tokens,
        tokenCfg.configs,
      ],
    },
  ];
}

/**
 * Configure etherscan verification mode for the target network.
 * On Avalanche Fuji (43113), switches `apiKey` to a per-network object so
 * `@nomicfoundation/hardhat-verify@2.0.14` uses Routescan's apiURL instead of
 * forcing Etherscan V2 (which returns HTTP 502 for 43113).
 * On the other 5 testnets, keeps the single-string Etherscan V2 apiKey.
 * @param {object} etherscanConfig
 * @param {string} networkName
 * @param {object} [env=process.env]
 * @returns {{provider: "routescan"|"etherscan-v2", apiKey: string|object}}
 */
function resolveVerifierConfig(etherscanConfig, networkName, env = process.env) {
  if (networkName === "avalancheFuji") {
    const key = env.SNOWTRACE_API_KEY || "snowtrace";
    return {
      provider: "routescan",
      apiKey: { avalancheFuji: key },
    };
  }
  const singleKey =
    typeof etherscanConfig.apiKey === "string" && etherscanConfig.apiKey.length > 0
      ? etherscanConfig.apiKey
      : env.ETHERSCAN_API_KEY || env.BASESCAN_API_KEY || "";
  if (!singleKey) {
    throw new Error(
      `Missing ETHERSCAN_API_KEY for verifying ${networkName} via Etherscan V2.`,
    );
  }
  return {
    provider: "etherscan-v2",
    apiKey: singleKey,
  };
}

let lastCall = 0;
async function pace() {
  const gap = 2500;
  const wait = lastCall + gap - Date.now();
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, wait));
  }
  lastCall = Date.now();
}

async function main() {
  const networkName = hre.network.name;
  const networkInfo = await hre.ethers.provider.getNetwork();
  const chainMeta = assertAllowedV2Network(networkName, networkInfo.chainId);
  if (chainMeta.isDryRun) {
    throw new Error("Explorer verification is not applicable on the local hardhat network.");
  }

  const recordPath =
    process.env.V2_RECORD_PATH || path.join(DEPLOYMENTS_DIR, "v2", `${networkName}.json`);
  if (!fs.existsSync(recordPath)) {
    throw new Error(`No V2 deployment record found at ${recordPath}.`);
  }
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  if (record.chainId !== Number(networkInfo.chainId)) {
    throw new Error(
      `Record chainId (${record.chainId}) does not match live chainId (${Number(networkInfo.chainId)}).`,
    );
  }

  const verifier = resolveVerifierConfig(hre.config.etherscan, networkName, process.env);
  hre.config.etherscan.apiKey = verifier.apiKey;
  if (Number(networkInfo.chainId) === AVALANCHE_FUJI_CHAIN_ID) {
    console.log("Verifier: Routescan (testnet.snowtrace.io) for Avalanche Fuji (43113)");
  } else {
    console.log(`Verifier: Etherscan V2 (chainid=${Number(networkInfo.chainId)})`);
  }

  const targets = buildV2VerifyTargets(record);
  const results = { verified: [], failed: [] };

  console.log(`\nVerifying V2 deployment: ${recordPath}\n${"=".repeat(60)}\n`);

  for (const target of targets) {
    process.stdout.write(`Verifying ${target.name} at ${target.address}... `);
    await pace();
    try {
      await hre.run("verify:verify", {
        address: target.address,
        contract: target.contract,
        constructorArguments: target.constructorArguments,
      });
      console.log("[OK]");
      results.verified.push(target.name);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg.includes("Already Verified") || msg.includes("already verified")) {
        console.log("[ALREADY VERIFIED]");
        results.verified.push(target.name);
      } else {
        console.log("[FAILED]");
        console.log(`  ${msg.slice(0, 300)}`);
        results.failed.push({ name: target.name, reason: msg.slice(0, 300) });
      }
    }
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log("V2 VERIFICATION SUMMARY");
  console.log(`${"=".repeat(60)}`);
  console.log(`Verified: ${results.verified.length}/${targets.length}`);
  console.log(`Failed:   ${results.failed.length}`);
  if (results.failed.length > 0) {
    for (const item of results.failed) {
      console.log(`  - ${item.name}: ${item.reason}`);
    }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("\n[ERROR]", err.message || err);
    process.exitCode = 1;
  });
}

module.exports = { buildV2VerifyTargets, resolveVerifierConfig };
