/**
 * MVP-SEC-05 Testnet Proof: Registry Separation
 *
 * Proves on a live testnet (e.g. Base Sepolia) that:
 *   1. CharityRegistry is deployed standalone and non-upgradeable.
 *   2. Charities (3 distinct wallets) are registered ONCE in CharityRegistry.
 *   3. CharityRegistry ownership is transferred to the 72-hour TimelockController
 *      whose sole proposer/executor/canceller is the Option A admin key (reconciling
 *      MVP-SEC-05 "writable only by the admin key" with MVP-SEC-04 / MVP-CHR-07
 *      timelock-owned 72h hold). Direct non-timelock writes revert.
 *   4. DonationV3 Instance #1 points at CharityRegistry and routes ERC20 + native
 *      donations to every registered charity with exact 0.5% fee / 99.5% net split.
 *   5. A second, completely separate DonationV3 Instance #2 (simulating a V2
 *      replacement deployment) points at the EXACT SAME CharityRegistry with ZERO
 *      re-entry or writes to CharityRegistry, and routes ERC20 + native donations
 *      to every registered charity with exact 0.5% fee / 99.5% net split while
 *      rejecting unregistered charities.
 *
 * Usage:
 *   npx hardhat run scripts/prove-registry-separation-testnet.cjs --network hardhat
 *   npx hardhat run scripts/prove-registry-separation-testnet.cjs --network baseSepolia
 */

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const ALLOWED_NETWORKS = new Set(["hardhat", "localhost", "baseSepolia", "optimismSepolia"]);
const FUND_HOLDING_DELAY = 72 * 60 * 60; // 259200s (72 hours)
const BASIS_POINTS = 10000n;
const EXPECTED_FEE_RATE = 50n; // 0.5%

const EXPLORERS = {
  baseSepolia: "https://sepolia.basescan.org",
  optimismSepolia: "https://sepolia-optimistic.etherscan.io",
};

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function waitForTx(tx, confirmations = 1) {
  const receipt = await tx.wait(confirmations);
  if (!receipt || receipt.status !== 1) {
    throw new Error(`Transaction failed: ${tx.hash}`);
  }
  return receipt;
}

function explorerAddress(networkName, address) {
  const base = EXPLORERS[networkName];
  return base ? `${base}/address/${address}` : null;
}

function explorerTx(networkName, hash) {
  const base = EXPLORERS[networkName];
  return base ? `${base}/tx/${hash}` : null;
}

async function main() {
  const networkName = hre.network.name;
  if (!ALLOWED_NETWORKS.has(networkName)) {
    throw new Error(
      `Refusing to run testnet proof on network "${networkName}". Allowed: ${[...ALLOWED_NETWORKS].join(", ")}`,
    );
  }

  const [deployer] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  const startBlock = await ethers.provider.getBlockNumber();
  const startBalance = await ethers.provider.getBalance(deployer.address);
  const confirmations = networkName === "hardhat" || networkName === "localhost" ? 1 : 2;

  console.log("============================================================");
  console.log(`MVP-SEC-05 Registry Separation Proof — ${networkName} (chainId ${chainId})`);
  console.log("============================================================");
  console.log(`Deployer / Admin / Donor : ${deployer.address}`);
  console.log(`Starting ETH balance     : ${ethers.formatEther(startBalance)} ETH`);
  console.log(`Starting block           : ${startBlock}`);

  // Distinct recipient addresses so every balance delta is independently verifiable on-chain.
  const treasuryAddress = ethers.Wallet.createRandom().address;
  const charities = [
    { label: "charityA", address: ethers.Wallet.createRandom().address },
    { label: "charityB", address: ethers.Wallet.createRandom().address },
    { label: "charityC", address: ethers.Wallet.createRandom().address },
  ];
  const unregisteredCharity = ethers.Wallet.createRandom().address;
  const causeId = ethers.id("mvp-sec-05-registry-separation-proof");

  console.log(`Proof Treasury           : ${treasuryAddress}`);
  for (const c of charities) {
    console.log(`Registered ${c.label}      : ${c.address}`);
  }
  console.log(`Unregistered probe       : ${unregisteredCharity}`);

  // ------------------------------------------------------------------
  // 1. Deploy 72h TimelockController (Option A admin as proposer/executor/canceller)
  // ------------------------------------------------------------------
  console.log("\n[1/7] Deploying 72h GiveTimelockController (TimelockController)...");
  const TimelockController = await ethers.getContractFactory("TimelockController");
  const timelock72h = await TimelockController.deploy(
    FUND_HOLDING_DELAY,
    [deployer.address],
    [deployer.address],
    ethers.ZeroAddress,
  );
  const timelockDeployTx = timelock72h.deploymentTransaction();
  await waitForTx(timelockDeployTx, confirmations);
  const timelockAddr = await timelock72h.getAddress();
  console.log(`[OK] TimelockController (72h): ${timelockAddr} (tx: ${timelockDeployTx.hash})`);

  // ------------------------------------------------------------------
  // 2. Deploy standalone CharityRegistry & register 3 charities ONCE
  // ------------------------------------------------------------------
  console.log("\n[2/7] Deploying standalone CharityRegistry and registering 3 charities ONCE...");
  const CharityRegistry = await ethers.getContractFactory("CharityRegistry");
  const registry = await CharityRegistry.deploy(deployer.address);
  const registryDeployTx = registry.deploymentTransaction();
  await waitForTx(registryDeployTx, confirmations);
  const registryAddr = await registry.getAddress();
  console.log(`[OK] CharityRegistry: ${registryAddr} (tx: ${registryDeployTx.hash})`);

  const registerTx = await registry.registerCharities(charities.map((c) => c.address));
  const registerReceipt = await waitForTx(registerTx, confirmations);
  console.log(`[OK] Registered 3 charities in single batch (tx: ${registerTx.hash}, block: ${registerReceipt.blockNumber})`);

  for (const c of charities) {
    assert(await registry.isRegistered(c.address), `${c.label} not registered`);
    assert(await registry.isActive(c.address), `${c.label} not active`);
  }

  // ------------------------------------------------------------------
  // 3. Transfer CharityRegistry ownership to 72h TimelockController
  // ------------------------------------------------------------------
  console.log("\n[3/7] Transferring CharityRegistry ownership to 72h TimelockController...");
  const transferOwnTx = await registry.transferOwnership(timelockAddr);
  const transferOwnReceipt = await waitForTx(transferOwnTx, confirmations);
  const registryLockBlock = transferOwnReceipt.blockNumber;

  const currentRegistryOwner = await registry.owner();
  assert(currentRegistryOwner === timelockAddr, `Expected registry owner ${timelockAddr}, got ${currentRegistryOwner}`);
  const minDelay = await timelock72h.getMinDelay();
  assert(minDelay === BigInt(FUND_HOLDING_DELAY), `Expected 72h delay, got ${minDelay}`);

  const PROPOSER_ROLE = await timelock72h.PROPOSER_ROLE();
  const EXECUTOR_ROLE = await timelock72h.EXECUTOR_ROLE();
  const CANCELLER_ROLE = await timelock72h.CANCELLER_ROLE();
  assert(await timelock72h.hasRole(PROPOSER_ROLE, deployer.address), "Admin missing PROPOSER_ROLE");
  assert(await timelock72h.hasRole(EXECUTOR_ROLE, deployer.address), "Admin missing EXECUTOR_ROLE");
  assert(await timelock72h.hasRole(CANCELLER_ROLE, deployer.address), "Admin missing CANCELLER_ROLE");

  // Confirm direct write from EOA/deployer now reverts (must go through 72h timelock).
  let directWriteReverted = false;
  try {
    await registry.registerCharity.staticCall(unregisteredCharity);
  } catch (err) {
    directWriteReverted = true;
  }
  assert(directWriteReverted, "Direct registerCharity call should have reverted after timelock transfer");
  console.log(`[OK] CharityRegistry.owner() == ${timelockAddr} (72h timelock); direct EOA write reverts (tx: ${transferOwnTx.hash})`);

  // ------------------------------------------------------------------
  // 4. Deploy MockERC20 for ERC20 donation proof
  // ------------------------------------------------------------------
  console.log("\n[4/7] Deploying MockERC20 and minting test tokens...");
  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const mockToken = await MockERC20.deploy("Give Protocol Test Token", "GIVT");
  const mockDeployTx = mockToken.deploymentTransaction();
  await waitForTx(mockDeployTx, confirmations);
  const mockTokenAddr = await mockToken.getAddress();

  const mintTx = await mockToken.mint(deployer.address, ethers.parseEther("10000"));
  await waitForTx(mintTx, confirmations);
  console.log(`[OK] MockERC20: ${mockTokenAddr} (tx: ${mockDeployTx.hash})`);

  const tokenList = [mockTokenAddr, ethers.ZeroAddress];
  const tokenConfigs = [
    {
      enabled: true,
      perTxCap: ethers.parseEther("500"),
      dailyCap: ethers.parseEther("2500"),
      dailyWindowStart: 0n,
      dailyVolume: 0n,
      minDonation: ethers.parseEther("1"),
    },
    {
      enabled: true,
      perTxCap: ethers.parseEther("1"),
      dailyCap: ethers.parseEther("5"),
      dailyWindowStart: 0n,
      dailyVolume: 0n,
      minDonation: ethers.parseEther("0.001"),
    },
  ];

  // Helper: deploy a DonationV3 pointing at the shared CharityRegistry and route
  // ERC20 donations to EVERY registered charity + a native ETH donation to charityA.
  async function deployAndRoute(instanceLabel, erc20Gross, nativeGross) {
    const DonationV3 = await ethers.getContractFactory("DonationV3");
    const donation = await DonationV3.deploy(
      treasuryAddress,
      deployer.address, // owner: the deployer, for this throwaway proof only
      deployer.address, // pauser
      registryAddr,
      tokenList,
      tokenConfigs,
    );
    const deployTx = donation.deploymentTransaction();
    const deployReceipt = await waitForTx(deployTx, confirmations);
    const donationAddr = await donation.getAddress();

    assert((await donation.charityRegistry()) === registryAddr, `${instanceLabel}: wrong registry address`);
    assert((await donation.platformFeeRate()) === EXPECTED_FEE_RATE, `${instanceLabel}: wrong fee rate`);
    assert((await donation.owner()) === deployer.address, `${instanceLabel}: wrong owner`);

    // Verify all registered charities are visible immediately before any donation.
    for (const c of charities) {
      const info = await donation.getCharityInfo(c.address);
      assert(info.isRegistered && info.isActive, `${instanceLabel}: ${c.label} not active via registry`);
      assert(info.totalReceivedAmount === 0n, `${instanceLabel}: expected fresh totalReceived == 0`);
    }

    // Approve exact total ERC20 needed for all 3 charities.
    const totalErc20 = erc20Gross * BigInt(charities.length);
    const approveTx = await mockToken.approve(donationAddr, totalErc20);
    await waitForTx(approveTx, confirmations);

    const expectedFeeErc20 = (erc20Gross * EXPECTED_FEE_RATE) / BASIS_POINTS;
    const expectedNetErc20 = erc20Gross - expectedFeeErc20;

    const erc20Donations = [];
    for (const c of charities) {
      const charityBefore = await mockToken.balanceOf(c.address);
      const treasuryBefore = await mockToken.balanceOf(treasuryAddress);

      const tx = await donation["processDonation(address,address,uint256,uint256,bytes32)"](
        c.address,
        mockTokenAddr,
        erc20Gross,
        0n,
        causeId,
      );
      const receipt = await waitForTx(tx, confirmations);

      const charityAfter = await mockToken.balanceOf(c.address);
      const treasuryAfter = await mockToken.balanceOf(treasuryAddress);

      assert(
        charityAfter - charityBefore === expectedNetErc20,
        `${instanceLabel} ERC20 ${c.label}: charity delta mismatch`,
      );
      assert(
        treasuryAfter - treasuryBefore === expectedFeeErc20,
        `${instanceLabel} ERC20 ${c.label}: treasury delta mismatch`,
      );

      const event = receipt.logs
        .map((log) => {
          try {
            return donation.interface.parseLog(log);
          } catch {
            return null;
          }
        })
        .find((parsed) => parsed && parsed.name === "DonationProcessed");
      assert(Boolean(event), `${instanceLabel} ERC20 ${c.label}: DonationProcessed event missing`);
      assert(event.args.charity === c.address, `${instanceLabel} ERC20 ${c.label}: event charity mismatch`);
      assert(event.args.charityAmount === expectedNetErc20, `${instanceLabel} ERC20 ${c.label}: event net mismatch`);
      assert(event.args.platformTip === expectedFeeErc20, `${instanceLabel} ERC20 ${c.label}: event fee mismatch`);

      erc20Donations.push({
        charityLabel: c.label,
        charity: c.address,
        grossWei: erc20Gross.toString(),
        netToCharityWei: expectedNetErc20.toString(),
        feeToTreasuryWei: expectedFeeErc20.toString(),
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
        explorerUrl: explorerTx(networkName, tx.hash),
      });
    }

    // Native ETH donation to charityA
    const expectedFeeNative = (nativeGross * EXPECTED_FEE_RATE) / BASIS_POINTS;
    const expectedNetNative = nativeGross - expectedFeeNative;
    const nativeTarget = charities[0];
    const charityEthBefore = await ethers.provider.getBalance(nativeTarget.address);
    const treasuryEthBefore = await ethers.provider.getBalance(treasuryAddress);

    const nativeTx = await donation["donateNative(address,uint256,bytes32)"](
      nativeTarget.address,
      0n,
      causeId,
      { value: nativeGross },
    );
    const nativeReceipt = await waitForTx(nativeTx, confirmations);

    const charityEthAfter = await ethers.provider.getBalance(nativeTarget.address);
    const treasuryEthAfter = await ethers.provider.getBalance(treasuryAddress);
    assert(
      charityEthAfter - charityEthBefore === expectedNetNative,
      `${instanceLabel} native ${nativeTarget.label}: charity ETH delta mismatch`,
    );
    assert(
      treasuryEthAfter - treasuryEthBefore === expectedFeeNative,
      `${instanceLabel} native ${nativeTarget.label}: treasury ETH delta mismatch`,
    );

    // Verify unregistered charity reverts with CharityNotRegistered
    let unregisteredReverted = false;
    try {
      await donation["donateNative(address,uint256,bytes32)"].staticCall(
        unregisteredCharity,
        0n,
        causeId,
        { value: nativeGross },
      );
    } catch (err) {
      unregisteredReverted = true;
    }
    assert(unregisteredReverted, `${instanceLabel}: unregistered charity should revert`);

    return {
      address: donationAddr,
      explorerUrl: explorerAddress(networkName, donationAddr),
      deployTxHash: deployTx.hash,
      deployBlockNumber: deployReceipt.blockNumber,
      deployTxExplorerUrl: explorerTx(networkName, deployTx.hash),
      charityRegistry: registryAddr,
      platformFeeRate: Number(EXPECTED_FEE_RATE),
      owner: deployer.address,
      erc20Donations,
      nativeDonation: {
        charityLabel: nativeTarget.label,
        charity: nativeTarget.address,
        grossWei: nativeGross.toString(),
        netToCharityWei: expectedNetNative.toString(),
        feeToTreasuryWei: expectedFeeNative.toString(),
        txHash: nativeTx.hash,
        blockNumber: nativeReceipt.blockNumber,
        explorerUrl: explorerTx(networkName, nativeTx.hash),
      },
      unregisteredCharityRejected: unregisteredReverted,
    };
  }

  // ------------------------------------------------------------------
  // 5. Deploy DonationV3 Instance #1 and route to every registered charity
  // ------------------------------------------------------------------
  console.log("\n[5/7] Deploying DonationV3 Instance #1 and routing to all 3 registered charities...");
  const instance1 = await deployAndRoute(
    "DonationV3_1",
    ethers.parseEther("20"),
    ethers.parseEther("0.002"),
  );
  console.log(`[OK] DonationV3 #1: ${instance1.address}`);
  for (const d of instance1.erc20Donations) {
    console.log(`     ERC20  -> ${d.charityLabel} (${d.charity}): tx ${d.txHash}`);
  }
  console.log(`     Native -> ${instance1.nativeDonation.charityLabel} (${instance1.nativeDonation.charity}): tx ${instance1.nativeDonation.txHash}`);

  // ------------------------------------------------------------------
  // 6. Deploy DonationV3 Instance #2 pointing at SAME CharityRegistry (ZERO re-entry)
  // ------------------------------------------------------------------
  console.log("\n[6/7] Deploying DonationV3 Instance #2 pointing at SAME CharityRegistry (zero re-entry)...");
  const instance2 = await deployAndRoute(
    "DonationV3_2",
    ethers.parseEther("30"),
    ethers.parseEther("0.002"),
  );
  assert(instance2.address !== instance1.address, "Instance #2 must be a distinct deployment address");
  console.log(`[OK] DonationV3 #2: ${instance2.address}`);
  for (const d of instance2.erc20Donations) {
    console.log(`     ERC20  -> ${d.charityLabel} (${d.charity}): tx ${d.txHash}`);
  }
  console.log(`     Native -> ${instance2.nativeDonation.charityLabel} (${instance2.nativeDonation.charity}): tx ${instance2.nativeDonation.txHash}`);

  // ------------------------------------------------------------------
  // 7. Verify zero CharityRegistry events/writes occurred after ownership lock
  // ------------------------------------------------------------------
  console.log("\n[7/7] Auditing CharityRegistry logs for zero re-entry after initial registration...");
  const endBlock = await ethers.provider.getBlockNumber();
  const postLockRegistered = await registry.queryFilter(
    registry.filters.CharityRegistered(),
    registryLockBlock + 1,
    endBlock,
  );
  const postLockStatus = await registry.queryFilter(
    registry.filters.CharityStatusUpdated(),
    registryLockBlock + 1,
    endBlock,
  );
  assert(postLockRegistered.length === 0, `Expected 0 CharityRegistered events after lock, found ${postLockRegistered.length}`);
  assert(postLockStatus.length === 0, `Expected 0 CharityStatusUpdated events after lock, found ${postLockStatus.length}`);
  assert((await registry.owner()) === timelockAddr, "Registry owner changed unexpectedly");

  const endBalance = await ethers.provider.getBalance(deployer.address);
  console.log(`[OK] 0 registry mutations between block ${registryLockBlock + 1} and ${endBlock}`);
  console.log(`Ending ETH balance       : ${ethers.formatEther(endBalance)} ETH`);
  console.log(`Total ETH spent (incl. native donations): ${ethers.formatEther(startBalance - endBalance)} ETH`);

  const proofRecord = {
    requirement: "MVP-SEC-05",
    issue: "GiveProtocolFoundation/give-protocol-contracts#40",
    network: networkName,
    chainId: Number(chainId),
    timestamp: new Date().toISOString(),
    blockRange: { start: startBlock, registryLockedAt: registryLockBlock, end: endBlock },
    actors: {
      deployerAdminDonor: deployer.address,
      proofTreasury: treasuryAddress,
      registeredCharities: charities,
      unregisteredCharityProbe: unregisteredCharity,
    },
    contracts: {
      TimelockController72h: {
        address: timelockAddr,
        delaySeconds: FUND_HOLDING_DELAY,
        deployTxHash: timelockDeployTx.hash,
        explorerUrl: explorerAddress(networkName, timelockAddr),
      },
      CharityRegistry: {
        address: registryAddr,
        owner: timelockAddr,
        deployTxHash: registryDeployTx.hash,
        batchRegisterTxHash: registerTx.hash,
        batchRegisterTxExplorerUrl: explorerTx(networkName, registerTx.hash),
        transferOwnershipTxHash: transferOwnTx.hash,
        transferOwnershipTxExplorerUrl: explorerTx(networkName, transferOwnTx.hash),
        explorerUrl: explorerAddress(networkName, registryAddr),
      },
      MockERC20: {
        address: mockTokenAddr,
        deployTxHash: mockDeployTx.hash,
        explorerUrl: explorerAddress(networkName, mockTokenAddr),
      },
      DonationV3_Instance1: instance1,
      DonationV3_Instance2: instance2,
    },
    assertions: {
      standaloneRegistryOwnedBy72hTimelock: true,
      adminKeyIsTimelockProposerExecutorCanceller: true,
      directEoaRegistryWriteReverted: directWriteReverted,
      instance1AndInstance2DistinctAddresses: instance1.address !== instance2.address,
      instance1AndInstance2ShareSameRegistry: instance1.charityRegistry === registryAddr && instance2.charityRegistry === registryAddr,
      zeroRegistryEventsAfterLock: postLockRegistered.length === 0 && postLockStatus.length === 0,
      allRegisteredCharitiesRoutedOnInstance1: instance1.erc20Donations.length === charities.length,
      allRegisteredCharitiesRoutedOnInstance2NoReentry: instance2.erc20Donations.length === charities.length,
      unregisteredCharityRejectedOnBothInstances: instance1.unregisteredCharityRejected && instance2.unregisteredCharityRejected,
    },
  };

  if (networkName !== "hardhat" && networkName !== "localhost") {
    const outPath = path.join(__dirname, "..", "deployments", `mvp-sec-05-${networkName}-proof.json`);
    fs.writeFileSync(outPath, JSON.stringify(proofRecord, null, 2) + "\n");
    console.log(`\n[OK] Proof record written to: ${outPath}`);
  } else {
    console.log("\n[OK] Dry-run on local network succeeded (no deployment artifact written).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
