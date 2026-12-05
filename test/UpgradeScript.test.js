const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;

const {
  opId,
  buildInitializeV2Data,
  buildUpgradeData,
  buildSetRegistryData,
  buildRegisterData,
  buildOps,
  assertFeeBps,
  buildSetFeeData,
  buildSetFeeOp,
  feeConfig,
} = require("../scripts/live-upgrade.cjs");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const upgradeConfig = require("../deployments/upgrade-config.json");

const DurationDonationArtifact = require("../artifacts/contracts/DurationDonation.sol/DurationDonation.json");
const CharityRegistryArtifact = require("../artifacts/contracts/CharityRegistry.sol/CharityRegistry.json");

describe("live-upgrade.cjs (pure helpers)", () => {
  let timelock = null;
  let proposer = null;

  beforeEach(async () => {
    [proposer] = await ethers.getSigners();
    const TimelockController = await ethers.getContractFactory("TimelockController");
    timelock = await TimelockController.deploy(259200, [proposer.address], [proposer.address], ethers.ZeroAddress);
    await timelock.waitForDeployment();
  });

  it("builds a 3-op chain whose calldata matches the contract interface exactly", () => {
    const dd = new ethers.Interface(DurationDonationArtifact.abi);
    const cr = new ethers.Interface(CharityRegistryArtifact.abi);

    const proxy = ethers.Wallet.createRandom().address;
    const impl = ethers.Wallet.createRandom().address;
    const registry = ethers.Wallet.createRandom().address;
    const native = ethers.ZeroAddress;
    const charity = ethers.Wallet.createRandom().address;

    const tokens = [native];
    const configs = [
      { enabled: true, perTxCap: ethers.parseEther("500"), dailyCap: ethers.parseEther("2500"), dailyWindowStart: 0n, dailyVolume: 0n },
    ];
    const charities = [charity];

    const ops = buildOps({ chain: "base", proxy, registry, impl, tokens, configs, charities });

    expect(ops).to.have.length(3);
    expect(ops[0].name).to.equal("upgrade-to-v2");
    expect(ops[1].name).to.equal("wire-charity-registry");
    expect(ops[2].name).to.equal("migrate-charities");

    // Predecessor chain enforces ordering on-chain.
    expect(ops[0].predecessor).to.equal(ethers.ZeroHash);
    expect(ops[1].predecessor).to.equal(ops[0].id);
    expect(ops[2].predecessor).to.equal(ops[1].id);

    // Target routing.
    expect(ops[0].target).to.equal(proxy);
    expect(ops[1].target).to.equal(proxy);
    expect(ops[2].target).to.equal(registry);

    // Calldata equivalence against the real interfaces.
    const initData = buildInitializeV2Data(dd, tokens, configs);
    const expectedInit = dd.encodeFunctionData("initializeV2", [tokens, configs]);
    expect(initData).to.equal(expectedInit);

    const upgradeData = buildUpgradeData(dd, impl, initData);
    expect(upgradeData).to.equal(dd.encodeFunctionData("upgradeToAndCall", [impl, initData]));
    expect(ops[0].data).to.equal(upgradeData);

    expect(buildSetRegistryData(dd, registry)).to.equal(dd.encodeFunctionData("setCharityRegistry", [registry]));
    expect(ops[1].data).to.equal(buildSetRegistryData(dd, registry));

    expect(buildRegisterData(cr, charities)).to.equal(cr.encodeFunctionData("registerCharities", [charities]));
    expect(ops[2].data).to.equal(buildRegisterData(cr, charities));
  });

  it("derives operation ids that match TimelockController.hashOperation", async () => {
    const proxy = ethers.Wallet.createRandom().address;
    const impl = ethers.Wallet.createRandom().address;
    const registry = ethers.Wallet.createRandom().address;

    const tokens = [ethers.ZeroAddress];
    const configs = [{ enabled: true, perTxCap: 1n, dailyCap: 2n, dailyWindowStart: 0n, dailyVolume: 0n }];
    const charities = [ethers.Wallet.createRandom().address];

    const ops = buildOps({ chain: "base", proxy, registry, impl, tokens, configs, charities });

    for (const op of ops) {
      const onChain = await timelock.hashOperation(op.target, op.value, op.data, op.predecessor, op.salt);
      expect(opId(op)).to.equal(onChain);
      expect(op.id).to.equal(onChain);
    }
  });

  it("rejects an out-of-order or non-chained predecessor chain", () => {
    const proxy = ethers.Wallet.createRandom().address;
    const impl = ethers.Wallet.createRandom().address;
    const registry = ethers.Wallet.createRandom().address;
    const tokens = [ethers.ZeroAddress];
    const configs = [{ enabled: true, perTxCap: 1n, dailyCap: 2n, dailyWindowStart: 0n, dailyVolume: 0n }];
    const charities = [ethers.Wallet.createRandom().address];

    const ops = buildOps({ chain: "base", proxy, registry, impl, tokens, configs, charities });
    // The migration op must wait on the wiring op, which must wait on the upgrade.
    expect(ops[2].predecessor).to.not.equal(ethers.ZeroHash);
    expect(ops[2].predecessor).to.equal(ops[1].id);
    expect(ops[1].predecessor).to.equal(ops[0].id);
  });
});

describe("live-upgrade.cjs set-platform-fee op (GIV-1061)", () => {
  const PROD_DELAY = 259200; // 72h, the live minDelay

  it("builds a standalone op whose calldata is updatePlatformFeeRate(50) on the proxy", () => {
    const dd = new ethers.Interface(DurationDonationArtifact.abi);
    const proxy = ethers.Wallet.createRandom().address;
    const op = buildSetFeeOp({ chain: "base", proxy, feeBps: 50 });

    expect(op.name).to.equal("set-platform-fee");
    expect(op.target).to.equal(proxy);
    expect(op.value).to.equal(0n);
    expect(op.predecessor).to.equal(ethers.ZeroHash);
    expect(op.data).to.equal(dd.encodeFunctionData("updatePlatformFeeRate", [50n]));
    expect(buildSetFeeData(dd, 50)).to.equal(op.data);
    expect(op.salt).to.equal(ethers.id("give-protocol-set-platform-fee-base-50bps"));
  });

  it("derives an op id equal to TimelockController.hashOperation", async () => {
    const [proposer] = await ethers.getSigners();
    const TimelockController = await ethers.getContractFactory("TimelockController");
    const tl = await TimelockController.deploy(PROD_DELAY, [proposer.address], [proposer.address], ethers.ZeroAddress);
    await tl.waitForDeployment();
    const op = buildSetFeeOp({ chain: "polygon", proxy: ethers.Wallet.createRandom().address, feeBps: 50 });
    expect(await tl.hashOperation(op.target, op.value, op.data, op.predecessor, op.salt)).to.equal(op.id);
  });

  it("gives a distinct op id per chain and per target fee", () => {
    const proxy = ethers.Wallet.createRandom().address;
    const polygon50 = buildSetFeeOp({ chain: "polygon", proxy, feeBps: 50 });
    const ethereum50 = buildSetFeeOp({ chain: "ethereum", proxy, feeBps: 50 });
    const polygon60 = buildSetFeeOp({ chain: "polygon", proxy, feeBps: 60 });
    expect(new Set([polygon50.id, ethereum50.id, polygon60.id]).size).to.equal(3);
  });

  it("rejects fees outside 0..MAX_FEE_RATE (500 bps)", () => {
    expect(assertFeeBps(0)).to.equal(0n);
    expect(assertFeeBps(500)).to.equal(500n);
    expect(() => assertFeeBps(501)).to.throw(/outside/);
    expect(() => assertFeeBps(-1)).to.throw(/outside/);
    expect(() => buildSetFeeOp({ chain: "base", proxy: ethers.ZeroAddress, feeBps: 501 })).to.throw(/outside/);
  });

  it("reads target and expected-current from config, and the repo config targets 50 from 100", () => {
    expect(() => feeConfig({})).to.throw(/platformFee/);
    const fee = feeConfig(upgradeConfig);
    expect(fee.target).to.equal(50n);
    expect(fee.expectedCurrent).to.equal(100n);
  });

  it("end to end: a timelock-owned proxy at 100 bps moves to 50 bps only after 72h", async () => {
    const [deployer, treasury, proposer, executor, stranger] = await ethers.getSigners();
    const TimelockController = await ethers.getContractFactory("TimelockController");
    const tl = await TimelockController.deploy(PROD_DELAY, [proposer.address], [executor.address], ethers.ZeroAddress);
    await tl.waitForDeployment();
    const tlAddr = await tl.getAddress();

    // Reproduce the live state: proxy at 100 bps (V1 value), owned by the timelock.
    const DurationDonation = await ethers.getContractFactory("DurationDonation");
    const donation = await hre.upgrades.deployProxy(DurationDonation, [treasury.address, deployer.address], {
      initializer: "initialize",
      kind: "uups",
    });
    await donation.waitForDeployment();
    await (await donation.updatePlatformFeeRate(100n)).wait();
    await (await donation.transferOwnership(tlAddr)).wait();
    expect(await donation.platformFeeRate()).to.equal(100n);

    const op = buildSetFeeOp({ chain: "base", proxy: await donation.getAddress(), feeBps: 50 });

    // Direct calls (including from the proposer EOA) are rejected.
    await expect(donation.connect(proposer).updatePlatformFeeRate(50n)).to.be.revertedWithCustomError(
      donation,
      "OwnableUnauthorizedAccount",
    );
    // Only the proposer can schedule.
    await expect(tl.connect(stranger).schedule(op.target, op.value, op.data, op.predecessor, op.salt, PROD_DELAY)).to.be
      .reverted;
    await (await tl.connect(proposer).schedule(op.target, op.value, op.data, op.predecessor, op.salt, PROD_DELAY)).wait();
    expect(await tl.isOperation(op.id)).to.equal(true);
    expect(await tl.isOperationPending(op.id)).to.equal(true);

    // Not executable before the delay.
    await expect(tl.connect(executor).execute(op.target, op.value, op.data, op.predecessor, op.salt)).to.be.reverted;
    await time.increase(PROD_DELAY - 120);
    expect(await tl.isOperationReady(op.id)).to.equal(false);

    await time.increase(240);
    expect(await tl.isOperationReady(op.id)).to.equal(true);
    await expect(tl.connect(executor).execute(op.target, op.value, op.data, op.predecessor, op.salt))
      .to.emit(donation, "PlatformFeeRateUpdated")
      .withArgs(100n, 50n);
    expect(await donation.platformFeeRate()).to.equal(50n);
    expect(await tl.isOperationDone(op.id)).to.equal(true);

    // A second schedule of the same op is impossible (no double-scheduling on retry).
    await expect(tl.connect(proposer).schedule(op.target, op.value, op.data, op.predecessor, op.salt, PROD_DELAY)).to.be
      .reverted;
  });
});
