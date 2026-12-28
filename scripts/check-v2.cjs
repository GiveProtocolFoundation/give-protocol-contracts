/**
 * Read-only post-deployment verification for a V2 testnet record.
 * Never sends any transaction. Exits non-zero if any assertion fails.
 *
 * Usage:
 *   npm run check:v2:base-sepolia
 */
const hre = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const { v2TestnetTokenConfigFor } = require("./stage1-token-config.cjs");
const {
  FUND_HOLDING_DELAY,
  EXPECTED_FEE_RATE,
  assertAllowedV2Network,
} = require("./v2-deploy-lib.cjs");

const DEPLOYMENTS_DIR = path.join(__dirname, "..", "deployments");
const LOG_CHUNK_SIZE = 10000;

/**
 * Fetch RoleGranted / RoleRevoked logs in chunks and reconstruct current holders
 * for each role hash.
 * @param {object} timelock - Ethers Contract instance.
 * @param {object} provider - Ethers Provider.
 * @param {number} fromBlock - Deployment block of the timelock.
 * @param {string[]} roleHashes - Role bytes32 hashes to track.
 * @returns {Promise<Map<string, Set<string>>>} roleHash -> Set of lowercase holder addresses.
 */
async function reconstructRoleHolders(timelock, provider, fromBlock, roleHashes) {
  const holders = new Map();
  for (const hash of roleHashes) {
    holders.set(hash, new Set());
  }

  const latestBlock = await provider.getBlockNumber();
  const startBlock = Math.max(0, Number(fromBlock || 0));
  const grantedTopic = timelock.interface.getEvent("RoleGranted").topicHash;
  const revokedTopic = timelock.interface.getEvent("RoleRevoked").topicHash;
  const address = await timelock.getAddress();

  const events = [];
  let cursor = startBlock;
  let chunk = LOG_CHUNK_SIZE;
  while (cursor <= latestBlock) {
    const toBlock = Math.min(latestBlock, cursor + chunk - 1);
    try {
      const logs = await provider.getLogs({
        address,
        fromBlock: cursor,
        toBlock,
        topics: [[grantedTopic, revokedTopic]],
      });
      events.push(...logs);
      cursor = toBlock + 1;
    } catch (err) {
      if (chunk <= 500) {
        throw err;
      }
      chunk = Math.max(500, Math.floor(chunk / 2));
    }
  }

  events.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) {
      return a.blockNumber - b.blockNumber;
    }
    return a.index - b.index;
  });

  for (const log of events) {
    const parsed = timelock.interface.parseLog(log);
    if (!parsed) {
      continue;
    }
    const role = parsed.args.role;
    const set = holders.get(role);
    if (!set) {
      continue;
    }
    const account = parsed.args.account.toLowerCase();
    if (parsed.name === "RoleGranted") {
      set.add(account);
    } else if (parsed.name === "RoleRevoked") {
      set.delete(account);
    }
  }

  return holders;
}

/**
 * Run all read-only assertions against a completed V2 deployment record.
 * @param {object} hreInstance
 * @param {object} record
 * @returns {Promise<{passed: string[], failed: Array<{label: string, detail: string}>}>}
 */
async function checkV2Deployment(hreInstance, record) {
  const passed = [];
  const failed = [];
  const recordCheck = (ok, label, detail = "") => {
    if (ok) {
      passed.push(label);
    } else {
      failed.push({ label, detail });
    }
  };

  if (!record || record.status !== "complete") {
    recordCheck(false, "record.status == complete", `got "${record ? record.status : "missing"}"`);
    return { passed, failed };
  }

  const networkInfo = await hreInstance.ethers.provider.getNetwork();
  const liveChainId = Number(networkInfo.chainId);
  assertAllowedV2Network(record.network, liveChainId);
  recordCheck(
    liveChainId === record.chainId,
    "chainId matches record",
    `live=${liveChainId}, record=${record.chainId}`,
  );

  const roles = record.roles;
  const adminLower = roles.admin.toLowerCase();
  const timelockAddr = record.timelocks.fundHolding72h;
  const timelockLower = timelockAddr.toLowerCase();
  const registryAddr = record.contracts.CharityRegistry.address;
  const donationV3Addr = record.contracts.DonationV3.address;
  const mock18Addr = record.contracts.MockERC20.address;
  const mock6Addr = record.contracts.MockERC20Decimals.address;

  const timelock = await hreInstance.ethers.getContractAt("TimelockController", timelockAddr);
  const registry = await hreInstance.ethers.getContractAt("CharityRegistry", registryAddr);
  const donationV3 = await hreInstance.ethers.getContractAt("DonationV3", donationV3Addr);
  const mock18 = await hreInstance.ethers.getContractAt("MockERC20", mock18Addr);
  const mock6 = await hreInstance.ethers.getContractAt("MockERC20Decimals", mock6Addr);

  // 1. Mock token decimals
  const dec18 = await mock18.decimals();
  const dec6 = await mock6.decimals();
  recordCheck(dec18 === 18n, "MockERC20.decimals() == 18", `got ${dec18}`);
  recordCheck(dec6 === 6n, "MockERC20Decimals.decimals() == 6", `got ${dec6}`);

  // 2. Registry ownership and timelock delay
  const registryOwner = await registry.owner();
  recordCheck(
    registryOwner.toLowerCase() === timelockLower,
    "CharityRegistry.owner() == timelock",
    `got ${registryOwner}, expected ${timelockAddr}`,
  );

  const minDelay = await timelock.getMinDelay();
  recordCheck(
    minDelay === BigInt(FUND_HOLDING_DELAY),
    `TimelockController.getMinDelay() == ${FUND_HOLDING_DELAY}`,
    `got ${minDelay}`,
  );

  // 3. Timelock roles (direct hasRole checks + full log reconstruction)
  const DEFAULT_ADMIN_ROLE = await timelock.DEFAULT_ADMIN_ROLE();
  const PROPOSER_ROLE = await timelock.PROPOSER_ROLE();
  const EXECUTOR_ROLE = await timelock.EXECUTOR_ROLE();
  const CANCELLER_ROLE = await timelock.CANCELLER_ROLE();

  recordCheck(await timelock.hasRole(PROPOSER_ROLE, roles.admin), "admin has PROPOSER_ROLE");
  recordCheck(await timelock.hasRole(EXECUTOR_ROLE, roles.admin), "admin has EXECUTOR_ROLE");
  recordCheck(await timelock.hasRole(CANCELLER_ROLE, roles.admin), "admin has CANCELLER_ROLE");
  recordCheck(
    !(await timelock.hasRole(DEFAULT_ADMIN_ROLE, roles.admin)),
    "admin does NOT have DEFAULT_ADMIN_ROLE",
  );
  recordCheck(
    await timelock.hasRole(DEFAULT_ADMIN_ROLE, timelockAddr),
    "timelock self-holds DEFAULT_ADMIN_ROLE",
  );
  recordCheck(
    !(await timelock.hasRole(EXECUTOR_ROLE, ethers.ZeroAddress)),
    "EXECUTOR_ROLE is not open (address(0))",
  );

  const holderMap = await reconstructRoleHolders(
    timelock,
    hreInstance.ethers.provider,
    record.timelocks.fundHolding72hDeployBlockNumber || 0,
    [DEFAULT_ADMIN_ROLE, PROPOSER_ROLE, EXECUTOR_ROLE, CANCELLER_ROLE],
  );
  const checkExactHolders = (roleHash, label, expectedLower) => {
    const actual = [...(holderMap.get(roleHash) || new Set())].sort();
    const expected = [...expectedLower].sort();
    const ok =
      actual.length === expected.length && actual.every((addr, idx) => addr === expected[idx]);
    recordCheck(
      ok,
      `${label} exact holders`,
      `actual=[${actual.join(", ")}], expected=[${expected.join(", ")}]`,
    );
  };
  checkExactHolders(PROPOSER_ROLE, "PROPOSER_ROLE", [adminLower]);
  checkExactHolders(EXECUTOR_ROLE, "EXECUTOR_ROLE", [adminLower]);
  checkExactHolders(CANCELLER_ROLE, "CANCELLER_ROLE", [adminLower]);
  checkExactHolders(DEFAULT_ADMIN_ROLE, "DEFAULT_ADMIN_ROLE", [timelockLower]);

  // 4. DonationV3 core config
  const v3Owner = await donationV3.owner();
  const v3Pauser = await donationV3.pauser();
  const v3Treasury = await donationV3.giveProtocolTreasury();
  const v3Registry = await donationV3.charityRegistry();
  const v3Fee = await donationV3.platformFeeRate();
  const v3Paused = await donationV3.paused();

  recordCheck(
    v3Owner.toLowerCase() === timelockLower,
    "DonationV3.owner() == timelock",
    `got ${v3Owner}, expected ${timelockAddr}`,
  );
  recordCheck(
    v3Pauser.toLowerCase() === adminLower,
    "DonationV3.pauser() == admin",
    `got ${v3Pauser}, expected ${roles.admin}`,
  );
  recordCheck(
    v3Treasury.toLowerCase() === roles.treasury.toLowerCase(),
    "DonationV3.giveProtocolTreasury() == treasury",
    `got ${v3Treasury}, expected ${roles.treasury}`,
  );
  recordCheck(
    v3Registry.toLowerCase() === registryAddr.toLowerCase(),
    "DonationV3.charityRegistry() == CharityRegistry",
    `got ${v3Registry}, expected ${registryAddr}`,
  );
  recordCheck(
    v3Fee === EXPECTED_FEE_RATE,
    "DonationV3.platformFeeRate() == 50",
    `got ${v3Fee}`,
  );
  recordCheck(v3Paused === false, "DonationV3.paused() == false", `got ${v3Paused}`);

  // 5. All three token configurations match exactly
  const expectedCfg = v2TestnetTokenConfigFor(record.network, mock18Addr, mock6Addr);
  for (let i = 0; i < expectedCfg.tokens.length; i++) {
    const token = expectedCfg.tokens[i];
    const exp = expectedCfg.configs[i];
    const label = expectedCfg.summary[i].key;
    const onChain = await donationV3.tokenConfigs(token);
    const matches =
      onChain.enabled === exp.enabled &&
      onChain.perTxCap === exp.perTxCap &&
      onChain.dailyCap === exp.dailyCap &&
      onChain.minDonation === exp.minDonation;
    recordCheck(
      matches,
      `tokenConfigs[${label}] matches`,
      `onChain={enabled:${onChain.enabled},perTxCap:${onChain.perTxCap},dailyCap:${onChain.dailyCap},minDonation:${onChain.minDonation}}, ` +
        `expected={enabled:${exp.enabled},perTxCap:${exp.perTxCap},dailyCap:${exp.dailyCap},minDonation:${exp.minDonation}}`,
    );
  }

  // 6. Seeded charity states: A active, B unregistered, C registered but inactive
  const aReg = await registry.isRegistered(roles.charityA);
  const aAct = await registry.isActive(roles.charityA);
  recordCheck(aReg && aAct, "Charity A is registered and active", `isRegistered=${aReg}, isActive=${aAct}`);

  const bReg = await registry.isRegistered(roles.charityB);
  const bAct = await registry.isActive(roles.charityB);
  recordCheck(!bReg && !bAct, "Charity B is unregistered", `isRegistered=${bReg}, isActive=${bAct}`);

  const cReg = await registry.isRegistered(roles.charityC);
  const cAct = await registry.isActive(roles.charityC);
  recordCheck(cReg && !cAct, "Charity C is registered and inactive", `isRegistered=${cReg}, isActive=${cAct}`);

  return { passed, failed };
}

async function main() {
  const networkName = hre.network.name;
  const networkInfo = await hre.ethers.provider.getNetwork();
  assertAllowedV2Network(networkName, networkInfo.chainId);

  const recordPath =
    process.env.V2_RECORD_PATH || path.join(DEPLOYMENTS_DIR, "v2", `${networkName}.json`);
  if (!fs.existsSync(recordPath)) {
    throw new Error(`No V2 deployment record found at ${recordPath}.`);
  }
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));

  console.log(`\nChecking V2 deployment (read-only): ${recordPath}\n${"=".repeat(60)}`);
  const { passed, failed } = await checkV2Deployment(hre, record);

  for (const label of passed) {
    console.log(`  [PASS] ${label}`);
  }
  for (const item of failed) {
    console.log(`  [FAIL] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`);
  }

  console.log(`${"=".repeat(60)}`);
  console.log(`Passed: ${passed.length}, Failed: ${failed.length}`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("\n[ERROR]", err.message || err);
    process.exitCode = 1;
  });
}

module.exports = { reconstructRoleHolders, checkV2Deployment };
