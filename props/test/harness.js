// GIV-1045 shared harness for the V2 property campaign (Hardhat + fast-check).
//
// The reference model in this file mirrors DonationV3 / CharityRegistry as documented in
// docs/V2_AUDIT_SCOPE.md §3. Every fuzzed call is predicted by the model (exact success,
// or the exact custom error / panic) BEFORE it is sent; the on-chain result must match,
// and the full observable state is then compared against the model.

const { ethers, network } = require("hardhat");

const DAY = 86400n;
const BPS = 10000n;
const MAX_U256 = (1n << 256n) - 1n;
const ZERO32 = ethers.ZeroHash;
const GAS_LIMIT = 3_000_000n;

const env = {
  runs: Number(process.env.FUZZ_RUNS || 200),
  steps: Number(process.env.FUZZ_STEPS || 40),
  seed: process.env.FUZZ_SEED !== undefined ? Number(process.env.FUZZ_SEED) : 20261205,
  statsDir: process.env.FUZZ_STATS_DIR || "",
};

// ---------------------------------------------------------------- revert decoding

let decoders = [];
async function initDecoders() {
  const names = ["DonationV3", "CharityRegistry", "FuzzToken", "TimelockController"];
  decoders = [];
  for (const n of names) {
    const f = await ethers.getContractFactory(n);
    decoders.push(f.interface);
  }
}

function revertData(err) {
  const cands = [err?.data, err?.error?.data, err?.info?.error?.data, err?.error?.error?.data];
  for (const c of cands) {
    if (typeof c === "string" && c.startsWith("0x")) return c;
    if (c && typeof c.data === "string") return c.data;
  }
  return null;
}

/** Returns a canonical string: "Name(arg,arg)", "Panic(0x11)", "Error(msg)", or "raw:0x.." */
function decodeRevert(data) {
  if (!data || data === "0x") return "empty";
  if (data.startsWith("0x08c379a0")) {
    const [msg] = ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10));
    return `Error(${msg})`;
  }
  if (data.startsWith("0x4e487b71")) {
    const [code] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], "0x" + data.slice(10));
    return `Panic(0x${code.toString(16)})`;
  }
  for (const iface of decoders) {
    try {
      const e = iface.parseError(data);
      if (e) return `${e.name}(${e.args.map((a) => a.toString()).join(",")})`;
    } catch {
      // selector not in this interface; try the next one
    }
  }
  return `raw:${data}`;
}

// ---------------------------------------------------------------- chain helpers

async function latestTs() {
  const b = await ethers.provider.getBlock("latest");
  return BigInt(b.timestamp);
}

async function setNextTs(t) {
  await network.provider.send("evm_setNextBlockTimestamp", [Number(t)]);
}

/**
 * Send a tx with an explicit gas limit (so no eth_estimateGas runs at a different
 * timestamp than the one we pinned). Returns {ok, receipt} or {ok:false, reason}.
 */
async function send(contract, signer, fn, args, overrides = {}) {
  try {
    const tx = await contract.connect(signer)[fn](...args, { gasLimit: GAS_LIMIT, ...overrides });
    const receipt = await tx.wait();
    return { ok: true, receipt };
  } catch (err) {
    const data = revertData(err);
    return { ok: false, reason: data ? decodeRevert(data) : `noData:${String(err.message).slice(0, 160)}` };
  }
}

// ---------------------------------------------------------------- fixture

const TOKENS = ["T18", "T6", "NATIVE", "TU"]; // TU = never-configured (deny-by-default)

function stage1Configs() {
  return {
    T18: { enabled: true, perTxCap: 500n * 10n ** 18n, dailyCap: 2500n * 10n ** 18n, minDonation: 10n ** 15n },
    T6: { enabled: true, perTxCap: 500n * 10n ** 6n, dailyCap: 2500n * 10n ** 6n, minDonation: 10n ** 6n },
    NATIVE: { enabled: true, perTxCap: 5n * 10n ** 18n, dailyCap: 20n * 10n ** 18n, minDonation: 10n ** 14n },
  };
}

async function deployFixture() {
  await initDecoders();
  const s = await ethers.getSigners();
  const gov = s[0]; // stands in for the 72h TimelockController (owner of both contracts)
  const donors = [s[1], s[2], s[3]]; // s[3] is the "poor" donor
  const treasuries = [s[4], s[5]];
  const charities = [s[6], s[7], s[8]]; // 0 active, 1 deactivated, 2 never registered
  const outsiders = [s[9]];

  const Tok = await ethers.getContractFactory("FuzzToken");
  const t18 = await Tok.deploy("Token18", "T18", 18);
  const t6 = await Tok.deploy("Token6", "T6", 6);
  const tu = await Tok.deploy("Unconfigured", "TU", 18);

  const Reg = await ethers.getContractFactory("CharityRegistry");
  const registry = await Reg.deploy(gov.address);
  await registry.registerCharity(charities[0].address);
  await registry.registerCharity(charities[1].address);
  await registry.updateCharityStatus(charities[1].address, false);

  const cfg = stage1Configs();
  const toTuple = (c) => ({ ...c, dailyWindowStart: 0n, dailyVolume: 0n });
  const D = await ethers.getContractFactory("DonationV3");
  const donation = await D.deploy(
    treasuries[0].address,
    gov.address,
    gov.address, // pauser
    await registry.getAddress(),
    [await t18.getAddress(), await t6.getAddress(), ethers.ZeroAddress],
    [toTuple(cfg.T18), toTuple(cfg.T6), toTuple(cfg.NATIVE)],
  );
  const dAddr = await donation.getAddress();

  const rich18 = 10n ** 12n * 10n ** 18n;
  const rich6 = 10n ** 12n * 10n ** 6n;
  for (const [i, d] of donors.entries()) {
    const poor = i === 2;
    for (const [tok, amt] of [
      [t18, poor ? 50n * 10n ** 18n : rich18],
      [t6, poor ? 50n * 10n ** 6n : rich6],
      [tu, rich18],
    ]) {
      await tok.mint(d.address, amt);
      await tok.connect(d).approve(dAddr, MAX_U256);
    }
  }

  const addr = {
    T18: await t18.getAddress(),
    T6: await t6.getAddress(),
    NATIVE: ethers.ZeroAddress,
    TU: await tu.getAddress(),
  };
  const tokenContracts = { T18: t18, T6: t6, TU: tu };
  return { gov, donors, treasuries, charities, outsiders, registry, donation, addr, tokenContracts, cfg };
}

// ---------------------------------------------------------------- reference model

function initialModel(fx) {
  const tok = {};
  for (const k of TOKENS) {
    const c = fx.cfg[k];
    tok[k] = c
      ? { enabled: true, perTxCap: c.perTxCap, dailyCap: c.dailyCap, minDonation: c.minDonation, windowStart: 0n, volume: 0n }
      : { enabled: false, perTxCap: 0n, dailyCap: 0n, minDonation: 0n, windowStart: 0n, volume: 0n };
  }
  const chStatus = {};
  chStatus[fx.charities[0].address] = { registered: true, active: true };
  chStatus[fx.charities[1].address] = { registered: true, active: false };
  return {
    feeRate: 50n,
    feeChangedByOwner: false,
    paused: false,
    treasury: fx.treasuries[0].address,
    tok,
    ch: chStatus,
    totalReceived: {},
    donations: {},
    // log of successful donations: {tokKey, ts, amount, dailyCap}
    log: [],
  };
}

const err = (s) => ({ ok: false, err: s });

/** Pure prediction of _checkTokenCaps. Returns {err} or {newStart,newVolume}. */
function predictCaps(m, tokKey, tokAddr, amount, now) {
  const c = m.tok[tokKey];
  if (!c.enabled) return { err: `TokenNotAllowed(${tokAddr})` };
  if (c.minDonation === 0n) return { err: "InvalidAmount(0,Token minimum not configured)" };
  if (amount < c.minDonation) return { err: `InvalidAmount(${amount},Donation amount too small)` };
  if (amount > c.perTxCap) return { err: `ExceedsPerTxCap(${tokAddr},${amount},${c.perTxCap})` };
  let start = c.windowStart;
  let vol = c.volume;
  if (now >= start + DAY) {
    start = now;
    vol = 0n;
  }
  if (vol + amount > c.dailyCap) return { err: `ExceedsDailyCap(${tokAddr},${amount},${vol},${c.dailyCap})` };
  return { newStart: start, newVolume: vol + amount };
}

function predictCharity(m, ch) {
  const st = m.ch[ch];
  if (!st || !st.registered) return `CharityNotRegistered(${ch})`;
  if (!st.active) return `CharityNotActive(${ch})`;
  return null;
}

function slidingSum(m, tokKey, ts) {
  let s = 0n;
  for (const e of m.log) if (e.tokKey === tokKey && e.ts > ts - DAY && e.ts <= ts) s += e.amount;
  return s;
}

module.exports = {
  ethers,
  network,
  DAY,
  BPS,
  MAX_U256,
  ZERO32,
  TOKENS,
  env,
  send,
  latestTs,
  setNextTs,
  deployFixture,
  initialModel,
  predictCaps,
  predictCharity,
  slidingSum,
  decodeRevert,
  revertData,
  err,
};
