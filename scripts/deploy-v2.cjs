/**
 * V2-only testnet deployment entrypoint (MockERC20 18dp, MockERC20Decimals 6dp,
 * 72h TimelockController, CharityRegistry, and DonationV3).
 *
 * Refuses mainnets, moonbase, dirty working trees, duplicate/missing/zero roles,
 * and any address recorded for a mainnet deployment in deployments/.
 *
 * Usage:
 *   npm run deploy:v2:base-sepolia
 *   npx hardhat run scripts/deploy-v2.cjs --network hardhat   # local dry run
 */
const hre = require("hardhat");
const os = require("node:os");
const path = require("node:path");
const { REQUIRED_ROLE_ENV_KEYS, deployV2 } = require("./v2-deploy-lib.cjs");

async function main() {
  const networkName = hre.network.name;
  const isHardhatDryRun = networkName === "hardhat";

  const roles = {};
  for (const [roleKey, envKey] of Object.entries(REQUIRED_ROLE_ENV_KEYS)) {
    if (process.env[envKey]) {
      roles[roleKey] = process.env[envKey];
    }
  }

  let options = { roles };

  if (isHardhatDryRun) {
    const signers = await hre.ethers.getSigners();
    const missingAny = Object.keys(REQUIRED_ROLE_ENV_KEYS).some((k) => !roles[k]);
    if (missingAny) {
      console.log("[DRY RUN] Using local Hardhat signers 0..5 for unset role env vars.");
      roles.treasury = roles.treasury || signers[1].address;
      roles.donor = roles.donor || signers[2].address;
      roles.charityA = roles.charityA || signers[3].address;
      roles.charityB = roles.charityB || signers[4].address;
      roles.charityC = roles.charityC || signers[5].address;
    }
    const outputDir =
      process.env.V2_OUTPUT_DIR ||
      path.join(os.tmpdir(), "give-protocol-v2-dry-run");
    options = {
      roles,
      recordPath: path.join(outputDir, `${networkName}.json`),
      mainnetCheckDir: path.join(__dirname, "..", "deployments"),
      skipAddressesMerge: !process.env.V2_OUTPUT_DIR,
    };
  }

  await deployV2(hre, options);
}

main().catch((error) => {
  console.error("\n[ERROR]", error.message || error);
  process.exitCode = 1;
});
