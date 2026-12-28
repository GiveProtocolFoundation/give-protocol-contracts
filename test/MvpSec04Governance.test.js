const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { time } = require("@nomicfoundation/hardhat-network-helpers");

/**
 * MVP-SEC-04 & MVP-CHR-07 Governance, Pause/Unpause, and 72h Registry-Change Hold Tests.
 *
 * Mirrors the Option A production topology configured in scripts/deploy-universal.cjs:
 * - DonationV3 is owned by the 72h timelock; the hardware-wallet admin key is only its pauser
 *   (instant pause/unpause).
 * - CharityRegistry is owned by the 72h GiveTimelockController (un-waivable 72h on-chain hold
 *   for wallet additions, rotations, and status changes; cancellable during the hold window).
 */
describe("MVP-SEC-04: Option A Admin Pause & 72h On-Chain Registry Hold", () => {
  const HOLD_PERIOD = 72 * 60 * 60; // 72 hours (259,200 seconds)
  const PER_TX_CAP = ethers.parseEther("500");
  const DAILY_CAP = ethers.parseEther("2500");
  const MIN_DONATION = ethers.parseEther("1");

  let deployer = null;
  let adminKey = null; // Option A single hardware-wallet admin key
  let treasury = null;
  let donor = null;
  let nonOwner = null;
  let charityOldWallet = null;
  let charityNewWallet = null;

  let timelock = null;
  let registry = null;
  let donation = null;
  let token = null;

  /**
   * Helper: schedule and execute a single call on CharityRegistry through the 72h timelock.
   */
  async function execRegistryViaTimelock(callData, saltLabel) {
    const registryAddr = await registry.getAddress();
    const salt = ethers.id(saltLabel);
    await timelock.connect(adminKey).schedule(
      registryAddr,
      0,
      callData,
      ethers.ZeroHash,
      salt,
      HOLD_PERIOD,
    );
    await time.increase(HOLD_PERIOD);
    await timelock.connect(adminKey).execute(
      registryAddr,
      0,
      callData,
      ethers.ZeroHash,
      salt,
    );
  }

  beforeEach(async () => {
    [
      deployer,
      adminKey,
      treasury,
      donor,
      nonOwner,
      charityOldWallet,
      charityNewWallet,
    ] = await ethers.getSigners();

    // 1. Deploy 72h TimelockController (adminKey is proposer, executor, and canceller)
    const TimelockController = await ethers.getContractFactory("TimelockController");
    timelock = await TimelockController.deploy(
      HOLD_PERIOD,
      [adminKey.address],
      [adminKey.address],
      ethers.ZeroAddress, // self-governing
    );
    await timelock.waitForDeployment();

    // 2. Deploy standalone CharityRegistry owned by the 72h timelock
    const CharityRegistry = await ethers.getContractFactory("CharityRegistry");
    registry = await CharityRegistry.deploy(await timelock.getAddress());
    await registry.waitForDeployment();

    // 3. Deploy MockERC20 and fund donor
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    token = await MockERC20.deploy("Give Test Token", "GIVE");
    await token.waitForDeployment();
    await token.mint(donor.address, ethers.parseEther("10000"));

    // 4. Deploy DonationV3 owned by the 72h timelock, with adminKey as pauser
    const tokenAddr = await token.getAddress();
    const initialConfig = {
      enabled: true,
      perTxCap: PER_TX_CAP,
      dailyCap: DAILY_CAP,
      dailyWindowStart: 0,
      dailyVolume: 0,
      minDonation: MIN_DONATION,
    };

    const DonationV3 = await ethers.getContractFactory("DonationV3");
    donation = await DonationV3.deploy(
      treasury.address,
      await timelock.getAddress(),
      adminKey.address,
      await registry.getAddress(),
      [tokenAddr, ethers.ZeroAddress],
      [initialConfig, initialConfig],
    );
    await donation.waitForDeployment();

    // 5. Register initial charity wallet through the 72h timelock
    const registerData = registry.interface.encodeFunctionData("registerCharity", [
      charityOldWallet.address,
    ]);
    await execRegistryViaTimelock(registerData, "initial-charity-onboarding");
  });

  describe("Option A Ownership & Role Topology", () => {
    it("Should make the 72h timelock the DonationV3 owner and the admin key only its pauser", async () => {
      expect(await donation.owner()).to.equal(await timelock.getAddress());
      expect(await donation.pauser()).to.equal(adminKey.address);
    });

    it("Should delay fee, treasury, cap and pauser changes by 72h (F6)", async () => {
      const donationAddr = await donation.getAddress();
      const calls = [
        ["updatePlatformFeeRate", [500n]],
        ["updateTreasury", [nonOwner.address]],
        ["setTokenConfig", [await token.getAddress(), true, 1n, 1n, 1n]],
        ["setPauser", [nonOwner.address]],
      ];
      for (const [fn, args] of calls) {
        await expect(donation.connect(adminKey)[fn](...args))
          .to.be.revertedWithCustomError(donation, "OwnableUnauthorizedAccount");
      }

      const data = donation.interface.encodeFunctionData("updatePlatformFeeRate", [100n]);
      const salt = ethers.id("fee-change");
      const op = [donationAddr, 0, data, ethers.ZeroHash, salt];
      await timelock.connect(adminKey).schedule(...op, HOLD_PERIOD);
      await expect(timelock.connect(adminKey).execute(...op))
        .to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");
      await time.increase(HOLD_PERIOD);
      await timelock.connect(adminKey).execute(...op);
      expect(await donation.platformFeeRate()).to.equal(100n);
    });

    it("Should keep CharityRegistry owned by the 72h TimelockController", async () => {
      expect(await registry.owner()).to.equal(await timelock.getAddress());
      expect(await registry.owner()).to.not.equal(adminKey.address);
      expect(await timelock.getMinDelay()).to.equal(HOLD_PERIOD);
    });

    it("Should grant proposer, executor, and canceller roles only to the admin key", async () => {
      const proposerRole = await timelock.PROPOSER_ROLE();
      const executorRole = await timelock.EXECUTOR_ROLE();
      const cancellerRole = await timelock.CANCELLER_ROLE();

      expect(await timelock.hasRole(proposerRole, adminKey.address)).to.equal(true);
      expect(await timelock.hasRole(executorRole, adminKey.address)).to.equal(true);
      expect(await timelock.hasRole(cancellerRole, adminKey.address)).to.equal(true);

      expect(await timelock.hasRole(proposerRole, nonOwner.address)).to.equal(false);
      expect(await timelock.hasRole(executorRole, nonOwner.address)).to.equal(false);
      expect(await timelock.hasRole(cancellerRole, nonOwner.address)).to.equal(false);
    });
  });

  describe("Instant Emergency Pause / Unpause (IRP §5.5)", () => {
    it("Should allow the hardware-wallet admin key to pause and unpause immediately", async () => {
      const amount = ethers.parseEther("10");
      const tokenAddr = await token.getAddress();
      const donationAddr = await donation.getAddress();

      // Pause immediately (no timelock delay)
      await expect(donation.connect(adminKey).pause())
        .to.emit(donation, "Paused")
        .withArgs(adminKey.address);
      expect(await donation.paused()).to.equal(true);

      // All ERC20 and native donation entry points must revert while paused
      await token.connect(donor).approve(donationAddr, amount);
      await expect(
        donation.connect(donor)["processDonation(address,address,uint256,uint256)"](
          charityOldWallet.address,
          tokenAddr,
          amount,
          0,
        ),
      ).to.be.revertedWithCustomError(donation, "EnforcedPause");

      await expect(
        donation.connect(donor)["processDonationWithPercentageTip(address,address,uint256,uint256)"](
          charityOldWallet.address,
          tokenAddr,
          amount,
          0,
        ),
      ).to.be.revertedWithCustomError(donation, "EnforcedPause");

      await expect(
        donation.connect(donor)["processDonationWithSuggestedTip(address,address,uint256,uint8)"](
          charityOldWallet.address,
          tokenAddr,
          amount,
          0,
        ),
      ).to.be.revertedWithCustomError(donation, "EnforcedPause");

      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityOldWallet.address,
          0,
          { value: amount },
        ),
      ).to.be.revertedWithCustomError(donation, "EnforcedPause");

      // Unpause immediately
      await expect(donation.connect(adminKey).unpause())
        .to.emit(donation, "Unpaused")
        .withArgs(adminKey.address);
      expect(await donation.paused()).to.equal(false);

      // Donations succeed again after unpause (exact-amount ERC20 approval)
      await expect(
        donation.connect(donor)["processDonation(address,address,uint256,uint256)"](
          charityOldWallet.address,
          tokenAddr,
          amount,
          0,
        ),
      ).to.emit(donation, "DonationProcessed");

      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityOldWallet.address,
          0,
          { value: amount },
        ),
      ).to.emit(donation, "DonationProcessed");
    });

    it("Should reject pause and unpause from anyone but the pauser (including deployer)", async () => {
      await expect(
        donation.connect(nonOwner).pause(),
      ).to.be.revertedWithCustomError(donation, "NotPauser");

      await expect(
        donation.connect(deployer).pause(),
      ).to.be.revertedWithCustomError(donation, "NotPauser");

      await donation.connect(adminKey).pause();

      await expect(
        donation.connect(nonOwner).unpause(),
      ).to.be.revertedWithCustomError(donation, "NotPauser");

      await expect(
        donation.connect(deployer).unpause(),
      ).to.be.revertedWithCustomError(donation, "NotPauser");
    });
  });

  describe("72-Hour On-Chain Registry-Change Hold (MVP-CHR-07)", () => {
    it("Should block direct CharityRegistry mutations by the hardware-wallet admin key", async () => {
      await expect(
        registry.connect(adminKey).registerCharity(charityNewWallet.address),
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");

      await expect(
        registry.connect(adminKey).registerCharities([charityNewWallet.address]),
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");

      await expect(
        registry.connect(adminKey).updateCharityStatus(charityOldWallet.address, false),
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });

    it("Should refuse to shorten the 72h hold period on schedule", async () => {
      const registryAddr = await registry.getAddress();
      const callData = registry.interface.encodeFunctionData("registerCharity", [
        charityNewWallet.address,
      ]);

      await expect(
        timelock.connect(adminKey).schedule(
          registryAddr,
          0,
          callData,
          ethers.ZeroHash,
          ethers.id("too-short-hold"),
          HOLD_PERIOD - 1,
        ),
      ).to.be.revertedWithCustomError(timelock, "TimelockInsufficientDelay");
    });

    it("Should enforce the full 72h hold on wallet rotation while keeping existing wallet active", async () => {
      const registryAddr = await registry.getAddress();
      const targets = [registryAddr, registryAddr];
      const values = [0, 0];
      const payloads = [
        registry.interface.encodeFunctionData("registerCharity", [charityNewWallet.address]),
        registry.interface.encodeFunctionData("updateCharityStatus", [
          charityOldWallet.address,
          false,
        ]),
      ];
      const salt = ethers.id("wallet-rotation-1");

      // Schedule rotation after off-chain re-proof completes (starts 72h on-chain hold)
      await expect(
        timelock.connect(adminKey).scheduleBatch(
          targets,
          values,
          payloads,
          ethers.ZeroHash,
          salt,
          HOLD_PERIOD,
        ),
      ).to.emit(timelock, "CallScheduled");

      // Cannot execute immediately
      await expect(
        timelock.connect(adminKey).executeBatch(
          targets,
          values,
          payloads,
          ethers.ZeroHash,
          salt,
        ),
      ).to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");

      // During the hold: old wallet stays active & receives donations; new wallet is rejected
      await time.increase(HOLD_PERIOD - 60);
      expect(await registry.isActive(charityOldWallet.address)).to.equal(true);
      expect(await registry.isRegistered(charityNewWallet.address)).to.equal(false);

      const donationAmount = ethers.parseEther("5");
      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityOldWallet.address,
          0,
          { value: donationAmount },
        ),
      ).to.emit(donation, "DonationProcessed");

      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityNewWallet.address,
          0,
          { value: donationAmount },
        ),
      ).to.be.revertedWithCustomError(donation, "CharityNotRegistered");

      // Still cannot execute 1 second before 72h elapses
      await expect(
        timelock.connect(adminKey).executeBatch(
          targets,
          values,
          payloads,
          ethers.ZeroHash,
          salt,
        ),
      ).to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");

      // Once full 72h elapses, execution succeeds atomically
      await time.increase(61);
      await expect(
        timelock.connect(adminKey).executeBatch(
          targets,
          values,
          payloads,
          ethers.ZeroHash,
          salt,
        ),
      )
        .to.emit(registry, "CharityRegistered")
        .and.to.emit(registry, "CharityStatusUpdated")
        .withArgs(charityOldWallet.address, false);

      expect(await registry.isRegistered(charityNewWallet.address)).to.equal(true);
      expect(await registry.isActive(charityNewWallet.address)).to.equal(true);
      expect(await registry.isActive(charityOldWallet.address)).to.equal(false);

      // New wallet accepts donations; deactivated old wallet is rejected
      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityNewWallet.address,
          0,
          { value: donationAmount },
        ),
      ).to.emit(donation, "DonationProcessed");

      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityOldWallet.address,
          0,
          { value: donationAmount },
        ),
      ).to.be.revertedWithCustomError(donation, "CharityNotActive");
    });

    it("Should allow cancel-and-freeze during the 72h hold and preserve the existing wallet", async () => {
      const registryAddr = await registry.getAddress();
      const targets = [registryAddr, registryAddr];
      const values = [0, 0];
      const payloads = [
        registry.interface.encodeFunctionData("registerCharity", [charityNewWallet.address]),
        registry.interface.encodeFunctionData("updateCharityStatus", [
          charityOldWallet.address,
          false,
        ]),
      ];
      const salt = ethers.id("wallet-rotation-cancelled");

      await timelock.connect(adminKey).scheduleBatch(
        targets,
        values,
        payloads,
        ethers.ZeroHash,
        salt,
        HOLD_PERIOD,
      );

      const opId = await timelock.hashOperationBatch(
        targets,
        values,
        payloads,
        ethers.ZeroHash,
        salt,
      );

      // Non-canceller cannot cancel
      await expect(
        timelock.connect(nonOwner).cancel(opId),
      ).to.be.revertedWithCustomError(timelock, "AccessControlUnauthorizedAccount");

      // Notice Recipient triggers cancel-and-freeze within the 72h window -> admin cancels on-chain
      await time.increase(12 * 60 * 60); // 12 hours into the hold
      await expect(timelock.connect(adminKey).cancel(opId))
        .to.emit(timelock, "Cancelled")
        .withArgs(opId);

      // Even after 72h elapses, the cancelled change cannot be executed
      await time.increase(HOLD_PERIOD);
      await expect(
        timelock.connect(adminKey).executeBatch(
          targets,
          values,
          payloads,
          ethers.ZeroHash,
          salt,
        ),
      ).to.be.revertedWithCustomError(timelock, "TimelockUnexpectedOperationState");

      // Existing registered wallet remains active and continues receiving donations
      expect(await registry.isActive(charityOldWallet.address)).to.equal(true);
      expect(await registry.isRegistered(charityNewWallet.address)).to.equal(false);

      await expect(
        donation.connect(donor)["donateNative(address,uint256)"](
          charityOldWallet.address,
          0,
          { value: ethers.parseEther("5") },
        ),
      ).to.emit(donation, "DonationProcessed");
    });

    it("Should allow transferring CharityRegistry ownership via the 72h timelock (IRP §5.5)", async () => {
      const newTimelockOrOwner = ethers.Wallet.createRandom().address;
      const transferData = registry.interface.encodeFunctionData("transferOwnership", [
        newTimelockOrOwner,
      ]);

      await execRegistryViaTimelock(transferData, "transfer-registry-ownership");
      expect(await registry.owner()).to.equal(newTimelockOrOwner);
    });
  });
});
