const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const FUND_HOLDING_DELAY = 72 * 60 * 60; // 259200s (72 hours)
const BASIS_POINTS = 10000n;
const FEE_RATE = 50n; // 0.5%

describe("MVP-SEC-05: Registry Separation & Timelocked Admin Ownership", () => {
  let admin = null;
  let donor = null;
  let treasury = null;
  let charityA = null;
  let charityB = null;
  let charityC = null;
  let attacker = null;
  let timelock72h = null;
  let registry = null;
  let token = null;
  let tokenList = null;
  let tokenConfigs = null;

  beforeEach(async () => {
    [admin, donor, treasury, charityA, charityB, charityC, attacker] = await ethers.getSigners();

    // Deploy 72h TimelockController with Option A hardware-wallet admin as sole
    // proposer/executor/canceller and address(0) so timelock is self-administered.
    const TimelockController = await ethers.getContractFactory("TimelockController");
    timelock72h = await TimelockController.deploy(
      FUND_HOLDING_DELAY,
      [admin.address],
      [admin.address],
      ethers.ZeroAddress,
    );
    await timelock72h.waitForDeployment();

    // Deploy standalone CharityRegistry owned by the 72h timelock.
    const CharityRegistry = await ethers.getContractFactory("CharityRegistry");
    registry = await CharityRegistry.deploy(await timelock72h.getAddress());
    await registry.waitForDeployment();

    // Deploy MockERC20 and fund donor.
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    token = await MockERC20.deploy("Give Test Token", "GIVT");
    await token.waitForDeployment();
    await token.mint(donor.address, ethers.parseEther("10000"));

    tokenList = [await token.getAddress(), ethers.ZeroAddress];
    tokenConfigs = [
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
        perTxCap: ethers.parseEther("10"),
        dailyCap: ethers.parseEther("50"),
        dailyWindowStart: 0n,
        dailyVolume: 0n,
        minDonation: ethers.parseEther("0.001"),
      },
    ];
  });

  /**
   * Schedule and execute a CharityRegistry call through the 72h timelock.
   * @param {string} calldata Encoded CharityRegistry function call.
   * @param {string} saltLabel Unique label hashed as the timelock salt.
   */
  async function scheduleAndExecuteRegistryCall(calldata, saltLabel) {
    const salt = ethers.id(saltLabel);
    const registryAddr = await registry.getAddress();
    await timelock72h
      .connect(admin)
      .schedule(registryAddr, 0n, calldata, ethers.ZeroHash, salt, FUND_HOLDING_DELAY);
    await time.increase(FUND_HOLDING_DELAY);
    await timelock72h
      .connect(admin)
      .execute(registryAddr, 0n, calldata, ethers.ZeroHash, salt);
  }

  /**
   * Assert ERC20 routing on both DonationV3 instances for a registered charity.
   * @param {object} params Routing check parameters.
   */
  async function assertErc20RoutingForCharity({
    charity,
    v3First,
    v3Second,
    tokenAddr,
    grossErc20,
    expectedNetErc20,
    causeId,
  }) {
    const beforeFirst = await token.balanceOf(charity.address);
    await expect(
      v3First.connect(donor)[
        "processDonation(address,address,uint256,uint256,bytes32)"
      ](charity.address, tokenAddr, grossErc20, 0n, causeId),
    ).to.emit(v3First, "DonationProcessed");
    expect((await token.balanceOf(charity.address)) - beforeFirst).to.equal(expectedNetErc20);

    const beforeSecond = await token.balanceOf(charity.address);
    await expect(
      v3Second.connect(donor)[
        "processDonation(address,address,uint256,uint256,bytes32)"
      ](charity.address, tokenAddr, grossErc20, 0n, causeId),
    ).to.emit(v3Second, "DonationProcessed");
    expect((await token.balanceOf(charity.address)) - beforeSecond).to.equal(expectedNetErc20);
  }

  it("Routes ERC20 and native donations to every registered charity on a second DonationV3 deployment with zero re-entry", async () => {
    // Register 3 charities ONCE through the 72h timelock.
    const batchCalldata = registry.interface.encodeFunctionData("registerCharities", [
      [charityA.address, charityB.address, charityC.address],
    ]);
    await scheduleAndExecuteRegistryCall(batchCalldata, "initial-batch-registration");

    const DonationV3 = await ethers.getContractFactory("DonationV3");
    const registryAddr = await registry.getAddress();
    const tokenAddr = await token.getAddress();
    const causeId = ethers.id("mvp-sec-05-unit");

    // Deploy DonationV3 Instance #1 pointing at CharityRegistry.
    const v3First = await DonationV3.deploy(
      treasury.address,
      await timelock72h.getAddress(),
      admin.address,
      registryAddr,
      tokenList,
      tokenConfigs,
    );
    await v3First.waitForDeployment();
    expect(await v3First.owner()).to.equal(await timelock72h.getAddress());
    expect(await v3First.pauser()).to.equal(admin.address);

    // Deploy DonationV3 Instance #2 (replacement) pointing at the EXACT SAME CharityRegistry.
    const v3Second = await DonationV3.deploy(
      treasury.address,
      await timelock72h.getAddress(),
      admin.address,
      registryAddr,
      tokenList,
      tokenConfigs,
    );
    await v3Second.waitForDeployment();

    expect(await v3First.getAddress()).to.not.equal(await v3Second.getAddress());
    expect(await v3First.charityRegistry()).to.equal(registryAddr);
    expect(await v3Second.charityRegistry()).to.equal(registryAddr);

    // Approve both instances and route to EVERY registered charity on BOTH instances
    // without touching CharityRegistry again.
    const grossErc20 = ethers.parseEther("100");
    const expectedFeeErc20 = (grossErc20 * FEE_RATE) / BASIS_POINTS;
    const expectedNetErc20 = grossErc20 - expectedFeeErc20;

    await token.connect(donor).approve(await v3First.getAddress(), grossErc20 * 3n);
    await token.connect(donor).approve(await v3Second.getAddress(), grossErc20 * 3n);

    const sharedParams = { v3First, v3Second, tokenAddr, grossErc20, expectedNetErc20, causeId };
    await assertErc20RoutingForCharity({ charity: charityA, ...sharedParams });
    await assertErc20RoutingForCharity({ charity: charityB, ...sharedParams });
    await assertErc20RoutingForCharity({ charity: charityC, ...sharedParams });

    // Native ETH donation also routes through Instance #2 with zero re-entry.
    const grossNative = ethers.parseEther("1");
    const expectedFeeNative = (grossNative * FEE_RATE) / BASIS_POINTS;
    const expectedNetNative = grossNative - expectedFeeNative;
    const ethBefore = await ethers.provider.getBalance(charityB.address);
    await expect(
      v3Second.connect(donor)[
        "donateNative(address,uint256,bytes32)"
      ](charityB.address, 0n, causeId, {
        value: grossNative,
      }),
    ).to.emit(v3Second, "DonationProcessed");
    expect((await ethers.provider.getBalance(charityB.address)) - ethBefore).to.equal(
      expectedNetNative,
    );

    // Unregistered address is rejected on Instance #2.
    await expect(
      v3Second.connect(donor)[
        "donateNative(address,uint256,bytes32)"
      ](attacker.address, 0n, causeId, {
        value: grossNative,
      }),
    ).to.be.revertedWithCustomError(v3Second, "CharityNotRegistered");
  });

  it("Enforces that CharityRegistry is writable only by the Option A admin key through the 72h timelock", async () => {
    const registryAddr = await registry.getAddress();
    const registerCalldata = registry.interface.encodeFunctionData("registerCharity", [
      charityA.address,
    ]);

    // 1. Direct call from attacker or even admin bypasses timelock -> reverted by Ownable.
    await expect(
      registry.connect(attacker).registerCharity(charityA.address),
    ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    await expect(
      registry.connect(admin).registerCharity(charityA.address),
    ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");

    // 2. Non-admin cannot schedule on the timelock.
    await expect(
      timelock72h
        .connect(attacker)
        .schedule(
          registryAddr,
          0n,
          registerCalldata,
          ethers.ZeroHash,
          ethers.id("attacker-attempt"),
          FUND_HOLDING_DELAY,
        ),
    ).to.be.revertedWithCustomError(timelock72h, "AccessControlUnauthorizedAccount");

    // 3. Admin schedules, waits 72h, and executes -> succeeds; non-admin cannot execute.
    const salt = ethers.id("admin-register-a");
    await timelock72h
      .connect(admin)
      .schedule(registryAddr, 0n, registerCalldata, ethers.ZeroHash, salt, FUND_HOLDING_DELAY);
    await time.increase(FUND_HOLDING_DELAY);

    await expect(
      timelock72h
        .connect(attacker)
        .execute(registryAddr, 0n, registerCalldata, ethers.ZeroHash, salt),
    ).to.be.revertedWithCustomError(timelock72h, "AccessControlUnauthorizedAccount");

    await timelock72h
      .connect(admin)
      .execute(registryAddr, 0n, registerCalldata, ethers.ZeroHash, salt);
    expect(await registry.isRegistered(charityA.address)).to.equal(true);
    expect(await registry.isActive(charityA.address)).to.equal(true);
  });

  it("Propagates registry deactivation immediately to both DonationV3 instances simultaneously", async () => {
    const batchCalldata = registry.interface.encodeFunctionData("registerCharities", [
      [charityA.address],
    ]);
    await scheduleAndExecuteRegistryCall(batchCalldata, "reg-a-for-deactivation");

    const DonationV3 = await ethers.getContractFactory("DonationV3");
    const registryAddr = await registry.getAddress();
    const v3First = await DonationV3.deploy(
      treasury.address,
      await timelock72h.getAddress(),
      admin.address,
      registryAddr,
      tokenList,
      tokenConfigs,
    );
    const v3Second = await DonationV3.deploy(
      treasury.address,
      await timelock72h.getAddress(),
      admin.address,
      registryAddr,
      tokenList,
      tokenConfigs,
    );
    await v3First.waitForDeployment();
    await v3Second.waitForDeployment();

    // Deactivate charityA in CharityRegistry via 72h timelock.
    const deactivateCalldata = registry.interface.encodeFunctionData("updateCharityStatus", [
      charityA.address,
      false,
    ]);
    await scheduleAndExecuteRegistryCall(deactivateCalldata, "deactivate-a");

    const grossNative = ethers.parseEther("0.1");
    await expect(
      v3First.connect(donor)[
        "donateNative(address,uint256)"
      ](charityA.address, 0n, { value: grossNative }),
    ).to.be.revertedWithCustomError(v3First, "CharityNotActive");

    await expect(
      v3Second.connect(donor)[
        "donateNative(address,uint256)"
      ](charityA.address, 0n, { value: grossNative }),
    ).to.be.revertedWithCustomError(v3Second, "CharityNotActive");
  });
});
