const { expect } = require("chai");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const hre = require("hardhat");
const { ethers } = hre;
const { Etherscan } = require("@nomicfoundation/hardhat-verify/internal/etherscan");

const {
  FUND_HOLDING_DELAY,
  POLYGON_MIN_TIP_WEI,
  V2_TESTNET_CHAINS,
  assertAllowedV2Network,
  collectMainnetRoleAddresses,
  validateV2Roles,
  assertCleanWorkingTreeForLiveDeploy,
  buildFeeOverrides,
  mergeV2IntoAddresses,
  deployV2,
} = require("../scripts/v2-deploy-lib.cjs");
const {
  buildV2VerifyTargets,
  resolveVerifierConfig,
} = require("../scripts/verify-v2.cjs");
const { checkV2Deployment } = require("../scripts/check-v2.cjs");

const REPO_ROOT = path.join(__dirname, "..");
const REAL_DEPLOYMENTS_DIR = path.join(REPO_ROOT, "deployments");

// Recorded live V1 mainnet addresses — used strictly as rejected test inputs.
const FORBIDDEN_MAINNET_1 = "0x399B5C9f102eA825f6960BF9Ec2d0A679B9e8266";
const FORBIDDEN_MAINNET_2 = "0x47bC8683b0D86296Cd596BfD2c670C0eD6D2De81";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildRoleSet(signers) {
  return {
    deployer: signers[0].address,
    treasury: signers[1].address,
    donor: signers[2].address,
    charityA: signers[3].address,
    charityB: signers[4].address,
    charityC: signers[5].address,
  };
}

describe("V2 testnet deploy, verify, and check tooling [MVP-DON-02]", () => {
  let signers = null;
  const tempDirs = [];

  before(async () => {
    signers = await ethers.getSigners();
  });

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function trackTemp(prefix) {
    const dir = makeTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  describe("network and chainId refusals", () => {
    it("allows all 6 launch testnets plus hardhat when chainId matches", () => {
      for (const [netName, meta] of Object.entries(V2_TESTNET_CHAINS)) {
        const resolved = assertAllowedV2Network(netName, meta.chainId);
        expect(resolved.chainId).to.equal(meta.chainId);
      }
    });

    it("refuses mainnets, moonbase, moonbeam, and unknown networks", () => {
      const forbidden = [
        ["base", 8453],
        ["optimism", 10],
        ["ethereum", 1],
        ["arbitrum", 42161],
        ["polygon", 137],
        ["avalanche", 43114],
        ["moonbase", 1287],
        ["moonbeam", 1284],
        ["unknownNet", 999999],
      ];
      for (const [netName, chainId] of forbidden) {
        expect(() => assertAllowedV2Network(netName, chainId)).to.throw(/Refusing to deploy on network/);
      }
    });

    it("refuses mismatched live chainId on an allowed testnet name", () => {
      expect(() => assertAllowedV2Network("baseSepolia", 1)).to.throw(/Chain ID mismatch/);
      expect(() => assertAllowedV2Network("polygonAmoy", 137)).to.throw(/Chain ID mismatch/);
      expect(() => assertAllowedV2Network("hardhat", 84532)).to.throw(/Chain ID mismatch/);
    });
  });

  describe("address and role guards", () => {
    it("accepts 6 distinct non-zero non-mainnet addresses", () => {
      const validated = validateV2Roles(buildRoleSet(signers), REAL_DEPLOYMENTS_DIR);
      expect(validated.admin).to.equal(validated.deployer);
      expect(validated.treasury).to.equal(signers[1].address);
      expect(validated.donor).to.equal(signers[2].address);
    });

    it("rejects missing, invalid, and zero addresses", () => {
      const missing = buildRoleSet(signers);
      delete missing.treasury;
      expect(() => validateV2Roles(missing, REAL_DEPLOYMENTS_DIR)).to.throw(/Missing required address for treasury/);

      const invalid = { ...buildRoleSet(signers), donor: "not-an-address" };
      expect(() => validateV2Roles(invalid, REAL_DEPLOYMENTS_DIR)).to.throw(/Invalid address for donor/);

      const zero = { ...buildRoleSet(signers), charityA: ethers.ZeroAddress };
      expect(() => validateV2Roles(zero, REAL_DEPLOYMENTS_DIR)).to.throw(/Zero address is not allowed for charityA/);
    });

    it("rejects duplicate addresses across roles, including treasury == donor", () => {
      const treasuryEqDonor = { ...buildRoleSet(signers), donor: signers[1].address };
      expect(() => validateV2Roles(treasuryEqDonor, REAL_DEPLOYMENTS_DIR)).to.throw(/treasury must differ from donor/);

      const dupCharity = { ...buildRoleSet(signers), charityC: signers[3].address };
      expect(() => validateV2Roles(dupCharity, REAL_DEPLOYMENTS_DIR)).to.throw(/Duplicate address/);

      const dupDeployer = { ...buildRoleSet(signers), treasury: signers[0].address };
      expect(() => validateV2Roles(dupDeployer, REAL_DEPLOYMENTS_DIR)).to.throw(/Duplicate address/);
    });

    it("collects and rejects live V1 mainnet role addresses from deployments/", () => {
      const mainnetMap = collectMainnetRoleAddresses(REAL_DEPLOYMENTS_DIR);
      expect(mainnetMap.has(FORBIDDEN_MAINNET_1.toLowerCase())).to.equal(true);
      expect(mainnetMap.has(FORBIDDEN_MAINNET_2.toLowerCase())).to.equal(true);

      for (const forbidden of [FORBIDDEN_MAINNET_1, FORBIDDEN_MAINNET_2]) {
        const withForbiddenDeployer = { ...buildRoleSet(signers), deployer: forbidden };
        expect(() => validateV2Roles(withForbiddenDeployer, REAL_DEPLOYMENTS_DIR)).to.throw(/matches recorded mainnet role/);

        const withForbiddenTreasury = { ...buildRoleSet(signers), treasury: forbidden };
        expect(() => validateV2Roles(withForbiddenTreasury, REAL_DEPLOYMENTS_DIR)).to.throw(/matches recorded mainnet role/);

        const withForbiddenDonor = { ...buildRoleSet(signers), donor: forbidden };
        expect(() => validateV2Roles(withForbiddenDonor, REAL_DEPLOYMENTS_DIR)).to.throw(/matches recorded mainnet role/);
      }
    });
  });

  describe("Polygon Amoy tip floor and clean-tree check", () => {
    it("applies the 30 gwei minimum priority fee floor on Polygon Amoy (80002)", async () => {
      const mockHre = {
        network: { config: {} },
        ethers: {
          provider: {
            getFeeData: () =>
              Promise.resolve({
                maxPriorityFeePerGas: 1000000000n,
                maxFeePerGas: 2000000000n,
                gasPrice: 2000000000n,
              }),
          },
        },
      };
      const feePlan = await buildFeeOverrides(mockHre, 80002n);
      expect(feePlan.mode).to.equal("eip1559");
      expect(feePlan.overrides.maxPriorityFeePerGas).to.equal(POLYGON_MIN_TIP_WEI);
      expect(feePlan.overrides.maxFeePerGas).to.equal(POLYGON_MIN_TIP_WEI * 2n);
    });

    it("does not double-multiply node maxFeePerGas on Polygon Amoy (80002)", async () => {
      const nodeTip = 34680000001n;
      const nodeMaxFee = 94680000001n;
      const mockHre = {
        network: { config: {} },
        ethers: {
          provider: {
            getFeeData: () =>
              Promise.resolve({
                maxPriorityFeePerGas: nodeTip,
                maxFeePerGas: nodeMaxFee,
                gasPrice: 64680000001n,
              }),
          },
        },
      };
      const feePlan = await buildFeeOverrides(mockHre, 80002n);
      expect(feePlan.mode).to.equal("eip1559");
      expect(feePlan.overrides.maxPriorityFeePerGas).to.equal(nodeTip);
      expect(feePlan.overrides.maxFeePerGas).to.equal(nodeMaxFee);
      expect(feePlan.effectiveGasPrice * 7030000n).to.be.lessThan(ethers.parseEther("0.7"));
    });

    it("refuses a dirty working tree on live testnets unless only the resumed V2 record is dirty", () => {
      const fakeRepo = trackTemp("give-dirty-check-");
      execFileSync("git", ["init"], { cwd: fakeRepo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: fakeRepo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: fakeRepo, stdio: "ignore" });
      fs.writeFileSync(path.join(fakeRepo, "README.md"), "init\n");
      execFileSync("git", ["add", "README.md"], { cwd: fakeRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: fakeRepo, stdio: "ignore" });

      // Clean tree passes
      const sha = assertCleanWorkingTreeForLiveDeploy(fakeRepo, "baseSepolia", false);
      expect(sha).to.match(/^[0-9a-f]{40}$/);

      // Unrelated dirty file fails even on resume
      fs.writeFileSync(path.join(fakeRepo, "extra.txt"), "dirty\n");
      expect(() => assertCleanWorkingTreeForLiveDeploy(fakeRepo, "baseSepolia", true)).to.throw(/dirty working tree/);
      fs.unlinkSync(path.join(fakeRepo, "extra.txt"));

      // In-progress V2 record file is tolerated ONLY when resuming that same network
      fs.mkdirSync(path.join(fakeRepo, "deployments", "v2"), { recursive: true });
      fs.writeFileSync(path.join(fakeRepo, "deployments", "v2", "baseSepolia.json"), "{}\n");
      expect(() => assertCleanWorkingTreeForLiveDeploy(fakeRepo, "baseSepolia", false)).to.throw(/dirty working tree/);
      expect(() => assertCleanWorkingTreeForLiveDeploy(fakeRepo, "optimismSepolia", true)).to.throw(/dirty working tree/);
      expect(assertCleanWorkingTreeForLiveDeploy(fakeRepo, "baseSepolia", true)).to.equal(sha);
    });
  });

  describe("legacy mainnet guard and verifier configuration", () => {
    it("deploy-universal.cjs refuses mainnet without ALLOW_LEGACY_MAINNET_DEPLOY=1", () => {
      const env = { ...process.env };
      delete env.ALLOW_LEGACY_MAINNET_DEPLOY;
      let errMsg = "";
      try {
        execFileSync("npx", ["hardhat", "run", "scripts/deploy-universal.cjs", "--network", "base"], {
          cwd: REPO_ROOT,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        errMsg = `${err.stdout || ""}${err.stderr || ""}`;
      }
      expect(errMsg).to.include("ALLOW_LEGACY_MAINNET_DEPLOY=1");
      expect(errMsg).to.include("legacy V1 contracts");
    });

    it("resolves all 6 testnets in hardhat.config.cjs with TESTNET_DEPLOYER_PRIVATE_KEY only", () => {
      const source = fs.readFileSync(path.join(REPO_ROOT, "hardhat.config.cjs"), "utf8");
      for (const netName of [
        "baseSepolia",
        "optimismSepolia",
        "ethereumSepolia",
        "arbitrumSepolia",
        "polygonAmoy",
        "avalancheFuji",
      ]) {
        const idx = source.indexOf(`${netName}: {`);
        expect(idx, `missing network ${netName}`).to.be.greaterThan(-1);
        const block = source.slice(idx, idx + 300);
        expect(block, `${netName} must use TESTNET_DEPLOYER_PRIVATE_KEY`).to.include(
          "process.env.TESTNET_DEPLOYER_PRIVATE_KEY",
        );
        expect(block, `${netName} must not fall back to PRIVATE_KEY`).to.not.include(
          "process.env.PRIVATE_KEY",
        );
        expect(block, `${netName} must not fall back to *_DEPLOYER_PRIVATE_KEY`).to.not.include(
          "BASE_DEPLOYER_PRIVATE_KEY",
        );
      }
    });

    it("verifies hardhat-verify routes 5 testnets to Etherscan V2 and Fuji to Routescan", () => {
      const customChains = hre.config.etherscan.customChains;
      const v2Testnets = [
        ["baseSepolia", 84532],
        ["optimismSepolia", 11155420],
        ["ethereumSepolia", 11155111],
        ["arbitrumSepolia", 421614],
        ["polygonAmoy", 80002],
      ];

      for (const [netName, expectedChainId] of v2Testnets) {
        const cfg = customChains.find((c) => c.network === netName);
        expect(typeof cfg, `missing customChain ${netName}`).to.not.equal("undefined");
        expect(cfg.chainId).to.equal(expectedChainId);
        expect(cfg.urls.apiURL).to.equal(`https://api.etherscan.io/v2/api?chainid=${expectedChainId}`);

        const verifier = resolveVerifierConfig({ apiKey: "dummy-v2-key" }, netName, {});
        expect(verifier.provider).to.equal("etherscan-v2");
        const client = Etherscan.fromChainConfig(verifier.apiKey, cfg);
        expect(client.apiUrl).to.equal("https://api.etherscan.io/v2/api");
        expect(client.chainId).to.equal(expectedChainId);
      }

      const fujiCfg = customChains.find((c) => c.network === "avalancheFuji");
      expect(fujiCfg.chainId).to.equal(43113);
      const fujiVerifier = resolveVerifierConfig({ apiKey: "dummy-v2-key" }, "avalancheFuji", {});
      expect(fujiVerifier.provider).to.equal("routescan");
      const fujiClient = Etherscan.fromChainConfig(fujiVerifier.apiKey, fujiCfg);
      expect(fujiClient.apiUrl).to.equal("https://api.routescan.io/v2/network/testnet/evm/43113/etherscan/api");
      expect(typeof fujiClient.chainId).to.equal("undefined");
    });

    it("builds verify-v2 constructor args with CharityRegistry(deployer) and DonationV3(admin)", () => {
      const roles = buildRoleSet(signers);
      const fakeRecord = {
        status: "complete",
        network: "baseSepolia",
        chainId: 84532,
        roles: { ...roles, admin: roles.deployer },
        contracts: {
          MockERC20: { address: "0x1000000000000000000000000000000000000001" },
          MockERC20Decimals: { address: "0x2000000000000000000000000000000000000002" },
          CharityRegistry: { address: "0x3000000000000000000000000000000000000003" },
          DonationV3: { address: "0x4000000000000000000000000000000000000004" },
        },
        timelocks: {
          fundHolding72h: "0x5000000000000000000000000000000000000005",
        },
      };
      const targets = buildV2VerifyTargets(fakeRecord);
      expect(targets).to.have.length(5);

      const registryTarget = targets.find((t) => t.name === "CharityRegistry");
      expect(registryTarget.constructorArguments).to.deep.equal([roles.deployer]);

      const timelockTarget = targets.find((t) => t.name === "TimelockController (72h)");
      expect(timelockTarget.constructorArguments).to.deep.equal([
        FUND_HOLDING_DELAY,
        [roles.deployer],
        [roles.deployer],
        ethers.ZeroAddress,
      ]);

      const donationTarget = targets.find((t) => t.name === "DonationV3");
      expect(donationTarget.constructorArguments[0]).to.equal(roles.treasury);
      expect(donationTarget.constructorArguments[1]).to.equal(fakeRecord.timelocks.fundHolding72h);
      expect(donationTarget.constructorArguments[2]).to.equal(roles.deployer);
      expect(donationTarget.constructorArguments[3]).to.equal(fakeRecord.contracts.CharityRegistry.address);
      expect(donationTarget.constructorArguments[4]).to.deep.equal([
        fakeRecord.contracts.MockERC20.address,
        fakeRecord.contracts.MockERC20Decimals.address,
        ethers.ZeroAddress,
      ]);
    });

    it("verify-universal.cjs uses the timelock as DonationV3 owner and the recorded admin as pauser", () => {
      const source = fs.readFileSync(path.join(REPO_ROOT, "scripts", "verify-universal.cjs"), "utf8");
      expect(source).to.include("deployment.admin ||");
      expect(source).to.include("DonationV3: [treasury, timelock72h, admin, registry, stage1.tokens, stage1.configs]");
    });
  });

  describe("V1 record preservation", () => {
    it("merges V2 records under addresses.json[network].v2 without mutating any V1 data", () => {
      const tmpDir = trackTemp("give-v1-preserve-");
      const originalRaw = fs.readFileSync(path.join(REAL_DEPLOYMENTS_DIR, "addresses.json"), "utf8");
      const originalParsed = JSON.parse(originalRaw);
      fs.writeFileSync(path.join(tmpDir, "addresses.json"), originalRaw);

      const sampleV2 = {
        schemaVersion: 1,
        status: "complete",
        network: "baseSepolia",
        chainId: 84532,
        contracts: { DonationV3: { address: "0x4000000000000000000000000000000000000004" } },
      };
      mergeV2IntoAddresses(tmpDir, "baseSepolia", sampleV2);

      const sampleAmoy = {
        schemaVersion: 1,
        status: "complete",
        network: "polygonAmoy",
        chainId: 80002,
        contracts: { DonationV3: { address: "0x6000000000000000000000000000000000000006" } },
      };
      mergeV2IntoAddresses(tmpDir, "polygonAmoy", sampleAmoy);

      const updated = JSON.parse(fs.readFileSync(path.join(tmpDir, "addresses.json"), "utf8"));
      const stripV2 = (entry) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "v2"));
      // Every pre-existing network entry remains intact (except baseSepolia/polygonAmoy gain updated `.v2`).
      for (const [netName, origEntry] of Object.entries(originalParsed)) {
        if (netName === "baseSepolia") {
          expect(stripV2(updated.baseSepolia)).to.deep.equal(stripV2(origEntry));
          expect(updated.baseSepolia.v2).to.deep.equal(sampleV2);
        } else if (netName === "polygonAmoy") {
          expect(stripV2(updated.polygonAmoy)).to.deep.equal(stripV2(origEntry));
          expect(updated.polygonAmoy.v2).to.deep.equal(sampleAmoy);
        } else {
          expect(updated[netName]).to.deep.equal(origEntry);
        }
      }
      expect(updated.polygonAmoy.v2).to.deep.equal(sampleAmoy);

      // Refuses merging incomplete records
      expect(() =>
        mergeV2IntoAddresses(tmpDir, "baseSepolia", { status: "in_progress", chainId: 84532 }),
      ).to.throw(/incomplete V2 deployment record/);
    });
  });

  describe("resume after failure at every step", () => {
    const stepsToInterrupt = [
      "mock18Deploy",
      "mock6Deploy",
      "timelockDeploy",
      "registryDeploy",
      "registerCharities",
      "deactivateCharityC",
      "transferRegistryOwnership",
      "donationV3Deploy",
      "mintMock18",
    ];

    async function assertResumeAfterStep(failAfterStep) {
      const tmpDir = trackTemp(`give-resume-${failAfterStep}-`);
      const originalRaw = fs.readFileSync(path.join(REAL_DEPLOYMENTS_DIR, "addresses.json"), "utf8");
      fs.writeFileSync(path.join(tmpDir, "addresses.json"), originalRaw);
      const recordPath = path.join(tmpDir, "v2", "hardhat.json");
      const roles = buildRoleSet(signers);

      let failedOnce = false;
      let errCaught = null;
      try {
        await deployV2(hre, {
          roles,
          deploymentsDir: tmpDir,
          mainnetCheckDir: REAL_DEPLOYMENTS_DIR,
          recordPath,
          retryOpts: { retryDelayMs: 0, lostTxDelayMs: 0 },
          afterStepHook: (stepName) => {
            if (stepName === failAfterStep && !failedOnce) {
              failedOnce = true;
              throw new Error(`Simulated failure after ${stepName}`);
            }
          },
        });
      } catch (err) {
        errCaught = err;
      }
      expect(errCaught, `expected simulated failure after ${failAfterStep}`).to.not.equal(null);
      expect(errCaught.message).to.include(`Simulated failure after ${failAfterStep}`);

      // While in progress, record is not complete and addresses.json is untouched.
      const midRecord = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      expect(midRecord.status).to.equal("in_progress");
      const midAddresses = fs.readFileSync(path.join(tmpDir, "addresses.json"), "utf8");
      expect(midAddresses).to.equal(originalRaw);

      // Resume run completes cleanly without redeploying already-recorded contracts.
      const finalRecord = await deployV2(hre, {
        roles,
        deploymentsDir: tmpDir,
        mainnetCheckDir: REAL_DEPLOYMENTS_DIR,
        recordPath,
        retryOpts: { retryDelayMs: 0, lostTxDelayMs: 0 },
      });
      expect(finalRecord.status).to.equal("complete");

      if (midRecord.contracts.MockERC20) {
        expect(finalRecord.contracts.MockERC20.address).to.equal(midRecord.contracts.MockERC20.address);
      }
      if (midRecord.contracts.MockERC20Decimals) {
        expect(finalRecord.contracts.MockERC20Decimals.address).to.equal(
          midRecord.contracts.MockERC20Decimals.address,
        );
      }
      if (midRecord.timelocks.fundHolding72h) {
        expect(finalRecord.timelocks.fundHolding72h).to.equal(midRecord.timelocks.fundHolding72h);
      }
      if (midRecord.contracts.CharityRegistry) {
        expect(finalRecord.contracts.CharityRegistry.address).to.equal(
          midRecord.contracts.CharityRegistry.address,
        );
      }
      if (midRecord.contracts.DonationV3) {
        expect(finalRecord.contracts.DonationV3.address).to.equal(midRecord.contracts.DonationV3.address);
      }

      const checkResult = await checkV2Deployment(hre, finalRecord);
      expect(checkResult.failed, JSON.stringify(checkResult.failed)).to.have.length(0);

      // Merged into addresses.json under hardhat.v2
      const updatedMaster = JSON.parse(fs.readFileSync(path.join(tmpDir, "addresses.json"), "utf8"));
      expect(updatedMaster.hardhat.v2.status).to.equal("complete");
    }

    stepsToInterrupt.forEach((failAfterStep) => {
      it(`resumes cleanly after simulated failure at ${failAfterStep}`, () =>
        assertResumeAfterStep(failAfterStep));
    });
  });

  describe("full local hardhat deploy, check-v2, and end-to-end donations", () => {
    it("passes check-v2 and settles 18-dp mock, 6-dp mock, and native donations with exact balances", async () => {
      const tmpDir = trackTemp("give-v2-e2e-");
      const recordPath = path.join(tmpDir, "v2", "hardhat.json");
      const roles = buildRoleSet(signers);
      const donor = signers[2];
      const treasuryAddr = roles.treasury;
      const charityA = roles.charityA;
      const charityB = roles.charityB;
      const charityC = roles.charityC;

      const record = await deployV2(hre, {
        roles,
        deploymentsDir: tmpDir,
        mainnetCheckDir: REAL_DEPLOYMENTS_DIR,
        recordPath,
        skipAddressesMerge: true,
        retryOpts: { retryDelayMs: 0, lostTxDelayMs: 0 },
      });

      const checkResult = await checkV2Deployment(hre, record);
      expect(checkResult.failed, JSON.stringify(checkResult.failed)).to.have.length(0);

      const mock18 = await ethers.getContractAt("MockERC20", record.contracts.MockERC20.address);
      const mock6 = await ethers.getContractAt("MockERC20Decimals", record.contracts.MockERC20Decimals.address);
      const donationV3 = await ethers.getContractAt("DonationV3", record.contracts.DonationV3.address);
      const donorDonationV3 = donationV3.connect(donor);
      const causeId = ethers.id("v2-testnet-e2e");

      // 1. 18-decimal mock donation: 100 GIVE gross -> 99.5 charityA, 0.5 treasury
      const gross18 = ethers.parseUnits("100", 18);
      const fee18 = (gross18 * 50n) / 10000n;
      const net18 = gross18 - fee18;
      await (await mock18.connect(donor).approve(record.contracts.DonationV3.address, gross18)).wait();

      const cA18Before = await mock18.balanceOf(charityA);
      const tr18Before = await mock18.balanceOf(treasuryAddr);
      const dn18Before = await mock18.balanceOf(donor.address);

      await (
        await donorDonationV3["processDonation(address,address,uint256,uint256,bytes32)"](
          charityA,
          record.contracts.MockERC20.address,
          gross18,
          0n,
          causeId,
        )
      ).wait();

      expect((await mock18.balanceOf(charityA)) - cA18Before).to.equal(net18);
      expect((await mock18.balanceOf(treasuryAddr)) - tr18Before).to.equal(fee18);
      expect(dn18Before - (await mock18.balanceOf(donor.address))).to.equal(gross18);
      expect(await mock18.balanceOf(record.contracts.DonationV3.address)).to.equal(0n);

      // 2. 6-decimal mock donation: 100 tUSDC gross -> 99.5 charityA, 0.5 treasury
      const gross6 = ethers.parseUnits("100", 6);
      const fee6 = (gross6 * 50n) / 10000n;
      const net6 = gross6 - fee6;
      await (await mock6.connect(donor).approve(record.contracts.DonationV3.address, gross6)).wait();

      const cA6Before = await mock6.balanceOf(charityA);
      const tr6Before = await mock6.balanceOf(treasuryAddr);
      const dn6Before = await mock6.balanceOf(donor.address);

      await (
        await donorDonationV3["processDonation(address,address,uint256,uint256,bytes32)"](
          charityA,
          record.contracts.MockERC20Decimals.address,
          gross6,
          0n,
          causeId,
        )
      ).wait();

      expect((await mock6.balanceOf(charityA)) - cA6Before).to.equal(net6);
      expect((await mock6.balanceOf(treasuryAddr)) - tr6Before).to.equal(fee6);
      expect(dn6Before - (await mock6.balanceOf(donor.address))).to.equal(gross6);
      expect(await mock6.balanceOf(record.contracts.DonationV3.address)).to.equal(0n);

      // 3. Native coin donation: 0.01 ETH gross -> 0.00995 charityA, 0.00005 treasury
      const grossNative = ethers.parseEther("0.01");
      const feeNative = (grossNative * 50n) / 10000n;
      const netNative = grossNative - feeNative;

      const cANatBefore = await ethers.provider.getBalance(charityA);
      const trNatBefore = await ethers.provider.getBalance(treasuryAddr);
      const dnNatBefore = await ethers.provider.getBalance(donor.address);

      const nativeTx = await donorDonationV3["donateNative(address,uint256,bytes32)"](
        charityA,
        0n,
        causeId,
        { value: grossNative },
      );
      const nativeReceipt = await nativeTx.wait();
      const nativeGasCost = nativeReceipt.gasUsed * nativeReceipt.gasPrice;

      expect((await ethers.provider.getBalance(charityA)) - cANatBefore).to.equal(netNative);
      expect((await ethers.provider.getBalance(treasuryAddr)) - trNatBefore).to.equal(feeNative);
      expect(dnNatBefore - (await ethers.provider.getBalance(donor.address))).to.equal(grossNative + nativeGasCost);
      expect(await ethers.provider.getBalance(record.contracts.DonationV3.address)).to.equal(0n);

      // 4. Negative paths: B unregistered, C inactive, native above 0.01 perTxCap
      await expect(
        donorDonationV3["donateNative(address,uint256,bytes32)"](
          charityB,
          0n,
          causeId,
          { value: ethers.parseEther("0.002") },
        ),
      ).to.be.revertedWithCustomError(donationV3, "CharityNotRegistered");

      await expect(
        donorDonationV3["donateNative(address,uint256,bytes32)"](
          charityC,
          0n,
          causeId,
          { value: ethers.parseEther("0.002") },
        ),
      ).to.be.revertedWithCustomError(donationV3, "CharityNotActive");

      await expect(
        donorDonationV3["donateNative(address,uint256,bytes32)"](
          charityA,
          0n,
          causeId,
          { value: ethers.parseEther("0.02") },
        ),
      ).to.be.revertedWithCustomError(donationV3, "ExceedsPerTxCap");
    });
  });
});
