// GIV-1045 · Property 8 — adversarial tokens and receivers (through mocks).
// Each case states what DonationV3 does (revert or accept) and the amounts are fuzzed with
// fast-check where the outcome depends on them. Results are summarised in V2_FUZZ_REPORT.md §P8.

const fc = require("fast-check");
const { expect } = require("chai");
const H = require("./harness");
const { ethers, network, BPS, MAX_U256, env } = H;

const RUNS = Math.max(10, Math.floor(env.runs / 4));
const CFG = (scale) => ({ enabled: true, perTxCap: 500n * scale, dailyCap: 10n ** 30n, dailyWindowStart: 0n, dailyVolume: 0n, minDonation: 1n });

describe("GIV-1045 · P8 adversarial tokens & receivers", function () {
  let fx, snap, dAddr;

  before(async function () {
    fx = await H.deployFixture();
    dAddr = await fx.donation.getAddress();
  });
  beforeEach(async function () {
    snap = await network.provider.send("evm_snapshot", []);
  });
  afterEach(async function () {
    await network.provider.send("evm_revert", [snap]);
  });

  async function enable(tokenAddr) {
    await fx.donation.connect(fx.gov).setTokenConfig(tokenAddr, true, CFG(10n ** 18n).perTxCap, CFG(10n ** 18n).dailyCap, 1n);
  }

  it("P8a reentrancy via token callback → inner call reverts ReentrancyGuardReentrantCall, outer donation settles once", async function () {
    const R = await (await ethers.getContractFactory("ReentrantToken")).deploy();
    const rAddr = await R.getAddress();
    await enable(rAddr);
    const donor = fx.donors[0];
    await R.mint(donor.address, 10n ** 24n);
    await R.connect(donor).approve(dAddr, MAX_U256);
    // the token tries to re-enter every state-changing entry point we can name
    const targets = [
      fx.donation.interface.encodeFunctionData("processDonation(address,address,uint256,uint256,bytes32)", [fx.charities[0].address, rAddr, 10n ** 18n, 0n, H.ZERO32]),
      fx.donation.interface.encodeFunctionData("donateNative(address,uint256)", [fx.charities[0].address, 0n]),
      fx.donation.interface.encodeFunctionData("setTokenConfig", [rAddr, true, 1n, 1n, 1n]),
      fx.donation.interface.encodeFunctionData("updateTreasury", [fx.outsiders[0].address]),
    ];
    const seen = [];
    for (const payload of targets) {
      await R.arm(dAddr, payload);
      const before = await R.balanceOf(fx.charities[0].address);
      await fx.donation.connect(donor)["processDonation(address,address,uint256,uint256)"](fx.charities[0].address, rAddr, 100n * 10n ** 18n, 0n);
      expect(await R.attempted()).to.equal(true);
      expect(await R.reentrySucceeded()).to.equal(false);
      seen.push(H.decodeRevert(await R.reentryRevertData()));
      const fee = (100n * 10n ** 18n * 50n) / BPS;
      expect((await R.balanceOf(fx.charities[0].address)) - before).to.equal(100n * 10n ** 18n - fee);
      expect(await R.balanceOf(dAddr)).to.equal(0n);
    }
    // nonReentrant fires first for donation entry points; owner-gated config fails on onlyOwner
    expect(seen[0]).to.equal("ReentrancyGuardReentrantCall()");
    expect(seen[1]).to.equal("ReentrancyGuardReentrantCall()");
    expect(seen[2]).to.equal(`OwnableUnauthorizedAccount(${rAddr})`);
    expect(seen[3]).to.equal(`OwnableUnauthorizedAccount(${rAddr})`);
    console.log("      reentry outcomes:", seen.join(" | "));
  });

  it("P8b reentrancy via native receiver (charity contract) → ReentrancyGuardReentrantCall, single settlement", async function () {
    const RN = await (await ethers.getContractFactory("ReentrantNativeReceiver")).deploy();
    const rn = await RN.getAddress();
    await fx.registry.connect(fx.gov).registerCharity(rn);
    await RN.arm(dAddr, fx.donation.interface.encodeFunctionData("donateNative(address,uint256)", [rn, 0n]));
    const v = 10n ** 18n;
    const before = await ethers.provider.getBalance(rn);
    await fx.donation.connect(fx.donors[0])["donateNative(address,uint256)"](rn, 0n, { value: v });
    expect(await RN.reentrySucceeded()).to.equal(false);
    expect(H.decodeRevert(await RN.reentryRevertData())).to.equal("ReentrancyGuardReentrantCall()");
    expect((await ethers.provider.getBalance(rn)) - before).to.equal(v - (v * 50n) / BPS);
    expect(await ethers.provider.getBalance(dAddr)).to.equal(0n);
  });

  it("P8c fee-on-transfer token → ACCEPTED; charity/treasury receive less than recorded (accounting overstates)", async function () {
    const F = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy(100n); // 1% burn
    const fAddr = await F.getAddress();
    await enable(fAddr);
    const donor = fx.donors[0];
    await F.mint(donor.address, 10n ** 30n);
    await F.connect(donor).approve(dAddr, MAX_U256);
    let worst = 0n;
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 10n ** 6n, max: 500n * 10n ** 18n }), fc.bigInt({ min: 0n, max: 10n ** 20n }), async (amount, tip) => {
        const c0 = await F.balanceOf(fx.charities[0].address);
        const t0 = await F.balanceOf(fx.treasuries[0].address);
        const r0 = await fx.donation.totalReceived(fx.charities[0].address);
        await fx.donation.connect(donor)["processDonation(address,address,uint256,uint256)"](fx.charities[0].address, fAddr, amount, tip);
        const fee = (amount * 50n) / BPS;
        const net = amount - fee;
        const gotC = (await F.balanceOf(fx.charities[0].address)) - c0;
        const gotT = (await F.balanceOf(fx.treasuries[0].address)) - t0;
        const recorded = (await fx.donation.totalReceived(fx.charities[0].address)) - r0;
        // what actually happens with a 1% transfer fee:
        expect(gotC).to.equal(net - (net * 100n) / BPS);
        expect(recorded).to.equal(net); // contract records the pre-transfer-fee net
        expect(gotT).to.equal(fee + tip - ((fee + tip) * 100n) / BPS);
        expect(await F.balanceOf(dAddr)).to.equal(0n); // still no dust in DonationV3
        if (recorded - gotC > worst) worst = recorded - gotC;
      }),
      { numRuns: RUNS, seed: env.seed },
    );
    console.log(`      max over-recorded amount for charity in campaign: ${worst} units (1% FOT)`);
  });

  it("P8d token whose transferFrom returns false → REVERTS SafeERC20FailedOperation, no state change", async function () {
    const RF = await (await ethers.getContractFactory("ReturnsFalseToken")).deploy();
    const a = await RF.getAddress();
    await enable(a);
    await RF.mint(fx.donors[0].address, 10n ** 24n);
    await RF.connect(fx.donors[0]).approve(dAddr, MAX_U256);
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 1n, max: 500n * 10n ** 18n }), async (amount) => {
        const res = await H.send(fx.donation, fx.donors[0], "processDonation(address,address,uint256,uint256)", [fx.charities[0].address, a, amount, 0n]);
        expect(res.ok).to.equal(false);
        expect(res.reason).to.equal(`SafeERC20FailedOperation(${a})`);
        expect((await fx.donation.tokenConfigs(a)).dailyVolume).to.equal(0n);
        expect(await fx.donation.totalReceived(fx.charities[0].address)).to.equal(0n);
      }),
      { numRuns: RUNS, seed: env.seed },
    );
  });

  it("P8e USDT-style token with no return value → ACCEPTED, conservation exact", async function () {
    const NR = await (await ethers.getContractFactory("NoReturnToken")).deploy();
    const a = await NR.getAddress();
    await enable(a);
    await NR.mint(fx.donors[0].address, 10n ** 30n);
    await NR.connect(fx.donors[0]).approve(dAddr, MAX_U256);
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 1n, max: 500n * 10n ** 18n }), fc.bigInt({ min: 0n, max: 10n ** 21n }), async (amount, tip) => {
        const c0 = await NR.balanceOf(fx.charities[0].address);
        const t0 = await NR.balanceOf(fx.treasuries[0].address);
        await fx.donation.connect(fx.donors[0])["processDonation(address,address,uint256,uint256)"](fx.charities[0].address, a, amount, tip);
        const gotC = (await NR.balanceOf(fx.charities[0].address)) - c0;
        const gotT = (await NR.balanceOf(fx.treasuries[0].address)) - t0;
        expect(gotC + gotT).to.equal(amount + tip);
        expect(gotC).to.equal(amount - (amount * 50n) / BPS);
        expect(await NR.balanceOf(dAddr)).to.equal(0n);
      }),
      { numRuns: RUNS, seed: env.seed },
    );
  });

  it("P8f native charity or treasury that rejects value → REVERTS (charity: per-donation; treasury: blocks all native donations with a fee or tip until owner repoints it)", async function () {
    const RJ = await (await ethers.getContractFactory("RejectingReceiver")).deploy();
    const rj = await RJ.getAddress();
    await fx.registry.connect(fx.gov).registerCharity(rj);
    let res = await H.send(fx.donation, fx.donors[0], "donateNative(address,uint256)", [rj, 0n], { value: 10n ** 18n });
    expect(res.reason).to.equal("Error(Transfer to charity failed)");
    await fx.donation.connect(fx.gov).updateTreasury(rj);
    res = await H.send(fx.donation, fx.donors[0], "donateNative(address,uint256)", [fx.charities[0].address, 0n], { value: 10n ** 18n });
    expect(res.reason).to.equal("Error(Transfer to treasury failed)");
    // a donation small enough that fee == 0 and no tip skips the treasury call and still settles
    await fx.donation.connect(fx.gov).setTokenConfig(ethers.ZeroAddress, true, 10n ** 18n, 10n ** 19n, 1n);
    res = await H.send(fx.donation, fx.donors[0], "donateNative(address,uint256)", [fx.charities[0].address, 0n], { value: 199n });
    expect(res.ok).to.equal(true);
  });

  it("P1 corollary: DonationV3 has no receive/fallback — direct native transfers revert", async function () {
    await expect(fx.donors[0].sendTransaction({ to: dAddr, value: 1n })).to.be.reverted;
  });
});
