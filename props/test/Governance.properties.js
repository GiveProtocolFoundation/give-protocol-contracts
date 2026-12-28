// GIV-1045 · P2 / P6 / "no upgrade surface" with the REAL 72h TimelockController as owner.
//
//  - Every state-changing function in the DonationV3 and CharityRegistry ABIs that is not a
//    donation entry point is called by random non-owner actors with fuzzed arguments: all must
//    revert with OwnableUnauthorizedAccount (catches any new/unguarded admin path).
//  - The proposer EOA cannot call admin functions directly; a scheduled op cannot execute
//    before 72h; after 72h it executes.
//  - Runtime bytecode of DonationV3 / CharityRegistry contains no DELEGATECALL / SELFDESTRUCT /
//    CALLCODE opcodes and the ABI has no upgrade entry points.

const fc = require("fast-check");
const { expect } = require("chai");
const H = require("./harness");
const { ethers, network, env } = H;

const DELAY = 72n * 3600n;
const DONATION_ENTRYPOINTS = new Set(["processDonation", "processDonationWithPercentageTip", "processDonationWithSuggestedTip", "donateNative"]);

function arbFor(type) {
  if (type === "address") return fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => ethers.getAddress(ethers.hexlify(b)));
  if (type === "bool") return fc.boolean();
  if (type.startsWith("uint")) return fc.oneof(fc.constantFrom(0n, 1n, 50n, 500n), fc.bigInt({ min: 0n, max: (1n << 128n) }));
  if (type === "bytes32") return fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => ethers.hexlify(b));
  if (type === "address[]") return fc.array(arbFor("address"), { maxLength: 3 });
  if (type.startsWith("tuple")) return fc.constant([]);
  throw new Error(`no arbitrary for ${type}`);
}

function argsArb(fragment) {
  return fc.tuple(
    ...fragment.inputs.map((p) => {
      if (p.baseType === "array" && p.arrayChildren.baseType === "tuple") {
        return fc.array(
          fc.record({ enabled: fc.boolean(), perTxCap: fc.bigInt({ min: 0n, max: 10n ** 24n }), dailyCap: fc.bigInt({ min: 0n, max: 10n ** 25n }), dailyWindowStart: fc.constant(0n), dailyVolume: fc.constant(0n), minDonation: fc.bigInt({ min: 0n, max: 10n ** 18n }) }),
          { maxLength: 2 },
        );
      }
      if (p.baseType === "array") return fc.array(arbFor(p.arrayChildren.type), { maxLength: 3 });
      return arbFor(p.type);
    }),
  );
}

const PAUSER = "0x000000000000000000000000000000000000dEaD"; // not one of the test signers

function opcodesPresent(code) {
  const bytes = ethers.getBytes(code);
  const found = new Set();
  for (let i = 0; i < bytes.length; i++) {
    const op = bytes[i];
    if (op >= 0x60 && op <= 0x7f) { i += op - 0x5f; continue; } // skip PUSH data
    if (op === 0xfe) break; // INVALID marks the start of metadata / data section
    found.add(op);
  }
  return found;
}

describe("GIV-1045 · Governance: owner-only surface under the 72h timelock", function () {
  let fx, tl, donation, registry;

  before(async function () {
    fx = await H.deployFixture();
    const TL = await ethers.getContractFactory("TimelockController");
    tl = await TL.deploy(DELAY, [fx.gov.address], [fx.gov.address], ethers.ZeroAddress);
    const tlAddr = await tl.getAddress();
    // fresh V2 pair owned by the timelock
    registry = await (await ethers.getContractFactory("CharityRegistry")).deploy(tlAddr);
    const c = H.initialModel(fx).tok.T18;
    donation = await (await ethers.getContractFactory("DonationV3")).deploy(fx.treasuries[0].address, tlAddr, PAUSER, await registry.getAddress(), [fx.addr.T18], [
      { enabled: true, perTxCap: c.perTxCap, dailyCap: c.dailyCap, dailyWindowStart: 0n, dailyVolume: 0n, minDonation: c.minDonation },
    ]);
  });

  for (const which of ["DonationV3", "CharityRegistry"]) {
    it(`P6 every non-donation state-changing function of ${which} reverts for every non-owner (incl. the timelock's own proposer)`, async function () {
      const c = which === "DonationV3" ? donation : registry;
      const fragments = c.interface.fragments.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability) && !DONATION_ENTRYPOINTS.has(f.name));
      const names = fragments.map((f) => f.format("sighash"));
      console.log(`      ${which} admin surface (${names.length}): ${names.join(", ")}`);
      const signers = [fx.gov, ...fx.donors, ...fx.treasuries, ...fx.charities, ...fx.outsiders];
      for (const frag of fragments) {
        await fc.assert(
          fc.asyncProperty(fc.integer({ min: 0, max: signers.length - 1 }), argsArb(frag), async (si, args) => {
            const res = await H.send(c, signers[si], frag.format("sighash"), args);
            expect(res.ok, `${frag.format("sighash")} by ${signers[si].address}`).to.equal(false);
            const err = ["pause", "unpause"].includes(frag.name) ? "NotPauser" : "OwnableUnauthorizedAccount";
            expect(res.reason).to.equal(`${err}(${signers[si].address})`);
          }),
          { numRuns: Math.max(10, Math.floor(env.runs / 10)), seed: env.seed },
        );
      }
    });
  }

  it("P2/P6 fee change only through the timelock: not before 72h, then bounded by MAX_FEE_RATE", async function () {
    const data = donation.interface.encodeFunctionData("updatePlatformFeeRate", [100n]);
    const target = await donation.getAddress();
    const salt = ethers.id("giv-1045");
    await tl.connect(fx.gov).schedule(target, 0, data, ethers.ZeroHash, salt, DELAY);
    let res = await H.send(tl, fx.gov, "execute", [target, 0, data, ethers.ZeroHash, salt]);
    expect(res.ok).to.equal(false);
    expect(res.reason).to.match(/^TimelockUnexpectedOperationState/);
    await network.provider.send("evm_increaseTime", [Number(DELAY)]);
    await network.provider.send("evm_mine", []);
    await tl.connect(fx.gov).execute(target, 0, data, ethers.ZeroHash, salt);
    expect(await donation.platformFeeRate()).to.equal(100n);
    // > MAX_FEE_RATE cannot be executed even through governance
    const bad = donation.interface.encodeFunctionData("updatePlatformFeeRate", [501n]);
    const salt2 = ethers.id("giv-1045-bad");
    await tl.connect(fx.gov).schedule(target, 0, bad, ethers.ZeroHash, salt2, DELAY);
    await network.provider.send("evm_increaseTime", [Number(DELAY)]);
    await network.provider.send("evm_mine", []);
    res = await H.send(tl, fx.gov, "execute", [target, 0, bad, ethers.ZeroHash, salt2]);
    expect(res.ok).to.equal(false);
    expect(res.reason).to.equal("InvalidFeeRate(501)");
    expect(await donation.platformFeeRate()).to.equal(100n);
  });

  it("No upgrade surface: no upgrade ABI, no DELEGATECALL/CALLCODE/SELFDESTRUCT in runtime bytecode", async function () {
    for (const c of [donation, registry]) {
      for (const n of ["upgradeTo", "upgradeToAndCall", "initialize", "proxiableUUID"]) expect(c.interface.getFunction(n)).to.equal(null);
      const ops = opcodesPresent(await ethers.provider.getCode(await c.getAddress()));
      expect(ops.has(0xf4), "DELEGATECALL").to.equal(false);
      expect(ops.has(0xf2), "CALLCODE").to.equal(false);
      expect(ops.has(0xff), "SELFDESTRUCT").to.equal(false);
    }
  });
});
