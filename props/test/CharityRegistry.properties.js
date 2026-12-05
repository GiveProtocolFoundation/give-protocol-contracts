// GIV-1045 · CharityRegistry model-based campaign (second target).
// Random sequences of register / registerCharities (with duplicates and address(0)) /
// updateCharityStatus by owner and non-owners over a pool of 6 addresses + address(0).
// Properties after every step:
//   R1 isActive ⇒ isRegistered;  R2 walletAddress == identity key for registered charities
//   R3 registration is permanent (no path unregisters);  R4 only the owner changes state
//   R5 exact outcome (success / revert reason) and events match the model
// DonationV3's consumption of the registry (P5) is covered in DonationV3.properties.js.

const fc = require("fast-check");
const { expect } = require("chai");
const H = require("./harness");
const { ethers, network, env } = H;

describe("GIV-1045 · CharityRegistry property campaign", function () {
  let s, owner, reg, pool, snap;
  const stats = { steps: 0, outcomes: {} };

  before(async function () {
    await H.deployFixture(); // initialises revert decoders
    s = await ethers.getSigners();
    owner = s[0];
    reg = await (await ethers.getContractFactory("CharityRegistry")).deploy(owner.address);
    pool = [...s.slice(10, 16).map((x) => x.address), ethers.ZeroAddress];
    snap = await network.provider.send("evm_snapshot", []);
  });

  const act = fc.record({
    caller: fc.oneof({ arbitrary: fc.constant(0), weight: 3 }, { arbitrary: fc.integer({ min: 1, max: 4 }), weight: 1 }),
    op: fc.constantFrom("register", "batch", "status", "status"),
    i: fc.integer({ min: 0, max: 6 }),
    batch: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }),
    status: fc.boolean(),
  });

  it(`R1–R5 hold over ${env.runs} runs (seed ${env.seed})`, async function () {
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 5, maxLength: env.steps, size: "max" }), async (actions) => {
        await network.provider.send("evm_revert", [snap]);
        snap = await network.provider.send("evm_snapshot", []);
        const m = {}; // addr -> {active}
        for (const [k, a] of actions.entries()) {
          stats.steps++;
          const caller = s[a.caller];
          const isOwner = a.caller === 0;
          const addr = pool[a.i];
          let pred, res, expectEvents = 0, apply = () => {};
          if (!isOwner) pred = `OwnableUnauthorizedAccount(${caller.address})`;
          if (a.op === "register") {
            if (!pred && addr === ethers.ZeroAddress) pred = "Error(Invalid charity address)";
            if (!pred && m[addr]) pred = "Error(Charity already registered)";
            apply = () => { m[addr] = { active: true }; };
            expectEvents = 1;
            res = await H.send(reg, caller, "registerCharity", [addr]);
          } else if (a.op === "batch") {
            const addrs = a.batch.map((j) => pool[j]);
            const fresh = [];
            for (const x of addrs) if (x !== ethers.ZeroAddress && !m[x] && !fresh.includes(x)) fresh.push(x);
            apply = () => fresh.forEach((x) => (m[x] = { active: true }));
            expectEvents = fresh.length;
            res = await H.send(reg, caller, "registerCharities", [addrs]);
          } else {
            if (!pred && !m[addr]) pred = `CharityNotRegistered(${addr})`;
            apply = () => { m[addr].active = a.status; };
            expectEvents = 1;
            res = await H.send(reg, caller, "updateCharityStatus", [addr, a.status]);
          }
          const key = `${a.op}:${res.ok ? "ok" : res.reason.replace(/\(.*$/, "")}`;
          stats.outcomes[key] = (stats.outcomes[key] || 0) + 1;
          if (pred) {
            expect(res.ok, `[R4/R5] step ${k} ${a.op} should revert ${pred}`).to.equal(false);
            expect(res.reason, `[R5] step ${k}`).to.equal(pred);
          } else {
            expect(res.ok, `[R5] step ${k} ${a.op} should succeed, got ${res.reason}`).to.equal(true);
            const evs = res.receipt.logs.map((l) => reg.interface.parseLog(l)).filter(Boolean);
            expect(evs.length, `[R5] step ${k} event count`).to.equal(expectEvents);
            apply();
          }
          for (const x of pool) {
            const [r, w, act] = await reg.getCharityInfo(x);
            expect(r, `[R3] ${x}`).to.equal(!!m[x]);
            expect(act, `[R5] active ${x}`).to.equal(!!m[x] && m[x].active);
            if (act) expect(r, "[R1]").to.equal(true);
            if (r) expect(w, "[R2]").to.equal(x);
          }
          expect(await reg.owner(), "[R4] owner").to.equal(owner.address);
        }
      }),
      { numRuns: env.runs, seed: env.seed },
    );
    console.log(JSON.stringify(stats));
  });
});
