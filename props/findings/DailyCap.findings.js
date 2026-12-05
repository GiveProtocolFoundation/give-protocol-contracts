// ============================================================================================
//  GIV-1045 · OPEN FINDINGS — THESE TESTS ARE EXPECTED TO FAIL UNTIL A DECISION IS MADE.
//  Run with: npm run test:props:findings     (NOT part of `npm test` or `npm run test:props`)
//
//  They assert the strict form of task property 4 ("the cumulative principal in ANY rolling
//  24h window never exceeds dailyCap"). DonationV3 is frozen; no contract change has been made.
//  Each finding needs an explicit decision from the project owner: fix (contract change +
//  re-audit of DonationV3) or accept (and correct the "rolling 24h" wording in
//  docs/V2_AUDIT_SCOPE.md §1/§3 and the NatSpec). See docs/audit-prep/V2_FUZZ_REPORT.md §Findings.
// ============================================================================================

const fc = require("fast-check");
const { expect } = require("chai");
const H = require("../test/harness");
const { ethers, network, DAY, env } = H;

const UNIT = 10n ** 18n;
const PER_TX = 500n * UNIT;
const DAILY = 2500n * UNIT;

describe("GIV-1045 FINDINGS (expected to FAIL) · DonationV3 daily cap", function () {
  let fx, snap;
  before(async function () {
    fx = await H.deployFixture();
  });
  beforeEach(async function () {
    snap = await network.provider.send("evm_snapshot", []);
  });
  afterEach(async function () {
    await network.provider.send("evm_revert", [snap]);
  });

  async function donateAt(ts, amount) {
    await H.setNextTs(ts);
    await fx.donation.connect(fx.donors[0])["processDonation(address,address,uint256,uint256)"](fx.charities[0].address, fx.addr.T18, amount, 0n);
  }

  it("FINDING F1 [OPEN]: the '24h window' is a fixed bucket, so ~2× dailyCap can settle within seconds across a bucket boundary", async function () {
    const t0 = (await H.latestTs()) + 10n;
    await donateAt(t0, 10n ** 15n); // opens the bucket at t0 with the minimum
    // fill the rest of bucket 1 one second before it expires
    let t = t0 + DAY - 5n;
    let filled = 10n ** 15n;
    while (filled + PER_TX <= DAILY) { await donateAt(t++, PER_TX); filled += PER_TX; }
    // the next second the bucket resets and a full dailyCap is available again
    let second = 0n;
    t = t0 + DAY;
    while (second + PER_TX <= DAILY) { await donateAt(t++, PER_TX); second += PER_TX; }
    const span = t - 1n - (t0 + DAY - 5n);
    const inWindow = filled - 10n ** 15n + second;
    console.log(`      settled ${ethers.formatUnits(inWindow, 18)} units within ${span}s (dailyCap ${ethers.formatUnits(DAILY, 18)})`);
    // STRICT property 4: any sliding 24h window ≤ dailyCap
    expect(inWindow, "principal settled inside one sliding 24h window").to.be.at.most(DAILY);
  });

  it("FINDING F2 [OPEN]: any owner setTokenConfig/setTokenConfigs call on an enabled token zeroes dailyVolume, granting a fresh dailyCap mid-window", async function () {
    const t0 = (await H.latestTs()) + 10n;
    for (let i = 0n; i < 5n; i++) await donateAt(t0 + i, PER_TX); // cap reached
    const cfg = await fx.donation.tokenConfigs(fx.addr.T18);
    expect(cfg.dailyVolume).to.equal(DAILY);
    // owner (timelock) re-applies the SAME parameters — e.g. as part of an unrelated batch update
    await H.setNextTs(t0 + 10n);
    await fx.donation.connect(fx.gov).setTokenConfig(fx.addr.T18, true, PER_TX, DAILY, 10n ** 15n);
    const after = await fx.donation.tokenConfigs(fx.addr.T18);
    console.log(`      dailyVolume after identical re-config: ${after.dailyVolume} (was ${cfg.dailyVolume}); windowStart ${after.dailyWindowStart}`);
    // STRICT property 4: a further donation in the same 24h must still be refused
    const res = await H.send(fx.donation, fx.donors[0], "processDonation(address,address,uint256,uint256)", [fx.charities[0].address, fx.addr.T18, PER_TX, 0n]);
    expect(res.ok, "donation beyond dailyCap in the same 24h after an identical re-config").to.equal(false);
  });

  it("FINDING F1 [OPEN] (fuzzer form): fast-check finds and shrinks a sliding-window overrun", async function () {
    let counter = null;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              // mostly back-to-back donations, sometimes a jump to near the end of a 24h bucket
              gap: fc.oneof({ arbitrary: fc.constant(1n), weight: 6 }, { arbitrary: fc.bigInt({ min: DAY - 30n, max: DAY }), weight: 2 }, { arbitrary: fc.bigInt({ min: 1n, max: 2n * DAY }), weight: 1 }),
              amt: fc.oneof({ arbitrary: fc.constant(PER_TX), weight: 4 }, { arbitrary: fc.constantFrom(100n * UNIT, 10n ** 15n), weight: 1 }),
            }),
            { minLength: 1, maxLength: 20, size: "max" },
          ),
          async (seq) => {
            await network.provider.send("evm_revert", [snap]);
            snap = await network.provider.send("evm_snapshot", []);
            let t = (await H.latestTs()) + 1n;
            const log = [];
            for (const { gap, amt } of seq) {
              t += gap;
              await H.setNextTs(t);
              const r = await H.send(fx.donation, fx.donors[0], "processDonation(address,address,uint256,uint256)", [fx.charities[0].address, fx.addr.T18, amt, 0n]);
              if (r.ok) log.push({ t, amt });
              const sum = log.filter((e) => e.t > t - DAY).reduce((a, e) => a + e.amt, 0n);
              if (sum > DAILY) return false;
            }
            return true;
          },
        ),
        { numRuns: env.runs, seed: env.seed },
      );
    } catch (e) {
      counter = e.message.split("\n").find((l) => l.startsWith("Counterexample")) || e.message.slice(0, 400);
      console.log(`      ${counter}`);
    }
    expect(counter, "strict sliding-window property must hold (no counterexample)").to.equal(null);
  });
});
