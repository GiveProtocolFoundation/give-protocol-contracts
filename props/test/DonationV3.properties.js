// GIV-1045 — SUPPLEMENTARY fast-check property campaign (fallback/cross-check; NOT the ac-2 evidence,
// which is the Foundry invariant suite in test-foundry/). Frozen V2 DonationV3 (+ CharityRegistry as consumed).
//
// Tooling: Hardhat (in-process EVM) + fast-check 4 model-based sequences. This is weaker than a
// coverage-guided EVM fuzzer (Foundry/Echidna/Medusa): inputs are drawn from typed, biased
// generators and checked against a hand-written reference model, but there is no
// bytecode-coverage feedback. See docs/audit-prep/V2_FUZZ_REPORT.md.
//
// Each fast-check run = a fresh snapshot + a random sequence of up to FUZZ_STEPS actions by
// multiple actors (3 donors incl. one under-funded, owner/"timelock", outsiders, charities):
// ERC20 (18-dp, 6-dp, never-configured) and native donations via every entry point and overload,
// optional tips (explicit / percentage / suggested), causeId, time warps incl. exact 24h window
// edges, pause/unpause, owner and non-owner configuration, treasury changes, registry
// registration / deactivation, and non-owner admin attempts.
//
// Labelled properties (P1..P7 map to the GIV-1045 task list; MODEL = exact-outcome oracle):
//   P1 conservation · P2 fee rate · P3 deny-by-default · P4 caps/minimum · P5 charity gating
//   P6 pause + owner-only · P7 causeId · MODEL every call's success/revert reason matches the model
//
// Property 4 is checked in the form the contract documents (§3: a 24h bucket that resets when
// `block.timestamp >= dailyWindowStart + 24h`). The stricter "any sliding 24h window" form is
// measured here (stats.slidingWindow) and asserted separately in
// props/findings/F1-F2.sliding-window.findings.js, where it FAILS (finding F1/F2).

const fc = require("fast-check");
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const H = require("./harness");
const { ethers, network, DAY, BPS, MAX_U256, ZERO32, env } = H;

const MAX_FEE_RATE = 500n;

function fail(label, msg, ctx) {
  const e = new Error(`[${label}] ${msg}${ctx ? " :: " + JSON.stringify(ctx, (_key, v) => (typeof v === "bigint" ? v.toString() : v)) : ""}`);
  e.propertyLabel = label;
  throw e;
}

// ---------------------------------------------------------------- arbitraries

const frac = fc.integer({ min: 0, max: 1_000_000 });
const causeArb = fc.oneof(
  { arbitrary: fc.constant(ZERO32), weight: 1 },
  { arbitrary: fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => ethers.hexlify(b)), weight: 3 },
);
const amountMode = fc.constantFrom("zero", "one", "minm1", "min", "mid", "mid", "mid", "cap", "cap", "capp1", "remain", "remain", "remainp1", "rand", "max");
const tipMode = fc.constantFrom("none", "none", "small", "small", "eq", "big", "huge", "overBal");
const callerArb = fc.oneof({ arbitrary: fc.constant(0), weight: 3 }, { arbitrary: fc.integer({ min: 1, max: 5 }), weight: 2 });

const erc20Act = fc.record({
  t: fc.constant("erc20"),
  actor: fc.integer({ min: 0, max: 2 }),
  tok: fc.constantFrom("T18", "T18", "T6", "T6", "TU"),
  ch: fc.integer({ min: 0, max: 3 }), // 0 active, 1 deactivated, 2 unregistered, 3 address(0)
  ch0bias: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, { arbitrary: fc.constant(false), weight: 2 }),
  mode: amountMode,
  frac,
  tipMode,
  tipFrac: frac,
  variant: fc.integer({ min: 0, max: 5 }), // 0/1 explicit tip (+/-cause), 2/3 pct, 4/5 suggested
  cause: causeArb,
  pct: fc.oneof(fc.constantFrom(0n, 500n, 1000n, 2000n, 10000n, 1n << 255n), fc.bigInt({ min: 0n, max: 50000n })),
  opt: fc.integer({ min: 0, max: 4 }),
});

const nativeAct = fc.record({
  t: fc.constant("native"),
  actor: fc.integer({ min: 0, max: 2 }),
  ch: fc.integer({ min: 0, max: 3 }),
  ch0bias: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, { arbitrary: fc.constant(false), weight: 2 }),
  mode: amountMode,
  frac,
  tipMode: fc.constantFrom("none", "none", "small", "all", "over"),
  tipFrac: frac,
  withCause: fc.boolean(),
  cause: causeArb,
});

const warpAct = fc.oneof(
  fc.record({
    t: fc.constant("warp"),
    kind: fc.constant("secs"),
    secs: fc.oneof(fc.constantFrom(1n, 60n, 3600n, 43200n, 86399n, 86400n, 86401n, 172800n), fc.bigInt({ min: 1n, max: 3n * 86400n })),
  }),
  fc.record({
    t: fc.constant("warp"),
    kind: fc.constant("edge"),
    tok: fc.constantFrom("T18", "T6", "NATIVE"),
    off: fc.integer({ min: -3, max: 3 }),
  }),
);

const pauseAct = fc.record({ t: fc.constantFrom("pause", "unpause", "unpause"), caller: callerArb });

// Burst: n back-to-back near-cap donations of one asset, so sequences actually reach the
// rolling daily cap (ExceedsDailyCap) and the window edges instead of reverting early.
const burstAct = fc.record({
  t: fc.constant("burst"),
  tok: fc.constantFrom("T18", "T6", "NATIVE"),
  n: fc.integer({ min: 2, max: 7 }),
  actor: fc.integer({ min: 0, max: 1 }),
  mode: fc.constantFrom("cap", "remain", "mid"),
  frac,
  cause: causeArb,
});

const cfgAct = fc.record({
  t: fc.constant("cfg"),
  caller: callerArb,
  tok: fc.constantFrom("T18", "T6", "NATIVE", "TU"),
  tok2: fc.constantFrom("T18", "T6", "NATIVE", "TU"),
  form: fc.constantFrom("single", "single", "batch1", "batch2", "mismatch"),
  enabled: fc.oneof({ arbitrary: fc.constant(true), weight: 4 }, { arbitrary: fc.constant(false), weight: 1 }),
  perTxUnits: fc.oneof(fc.constant(0n), fc.bigInt({ min: 1n, max: 1000n })),
  dailyRel: fc.constantFrom("lt", "eq", "x2", "x5", "x10"),
  minRel: fc.constantFrom("zero", "tiny", "unit", "eqcap", "gtcap"),
});

const feeAct = fc.record({
  t: fc.constant("fee"),
  caller: callerArb,
  rate: fc.oneof(fc.constantFrom(0n, 1n, 49n, 50n, 51n, 100n, 499n, 500n, 501n, 1000n, 10000n, MAX_U256), fc.bigInt({ min: 0n, max: 1000n })),
});

const treasuryAct = fc.record({ t: fc.constant("treasury"), caller: callerArb, to: fc.integer({ min: 0, max: 2 }) });

const regAct = fc.record({
  t: fc.constant("reg"),
  caller: callerArb,
  op: fc.constantFrom("register", "registerBatch", "status", "status"),
  ch: fc.integer({ min: 0, max: 3 }),
  ch2: fc.integer({ min: 0, max: 3 }),
  status: fc.boolean(),
});

const adminAct = fc.record({
  t: fc.constant("admin"),
  caller: fc.integer({ min: 0, max: 5 }),
  op: fc.constantFrom("transferOwnership", "renounceOwnership", "setCharityRegistry", "regTransferOwnership", "regRenounceOwnership"),
  zero: fc.boolean(),
});

const actionArb = fc.oneof(
  { arbitrary: erc20Act, weight: 10 },
  { arbitrary: nativeAct, weight: 5 },
  { arbitrary: warpAct, weight: 3 },
  { arbitrary: burstAct, weight: 3 },
  { arbitrary: pauseAct, weight: 1 }, // unpause is as likely as pause, so paused stretches stay short
  { arbitrary: cfgAct, weight: 2 },
  { arbitrary: feeAct, weight: 1 },
  { arbitrary: treasuryAct, weight: 1 },
  { arbitrary: regAct, weight: 1 },
  { arbitrary: adminAct, weight: 1 },
);

// ---------------------------------------------------------------- campaign state

let fx;
let snap;
let m;
let clock; // timestamp the *previous* block had (or a warped target - 1)
const stats = {
  runs: 0,
  steps: 0,
  outcomes: {},
  successes: { T18: 0, T6: 0, NATIVE: 0, TU: 0 },
  causeNonZeroEvents: 0,
  causeZeroOverloadEvents: 0,
  windowResets: 0,
  slidingWindow: { checks: 0, violations: 0, first: null },
};

function tally(kind, outcome) {
  const key = `${kind}:${outcome.replace(/\(.*$/, "")}`;
  stats.outcomes[key] = (stats.outcomes[key] || 0) + 1;
}

function callerSigner(i) {
  return [fx.gov, fx.donors[0], fx.donors[1], fx.outsiders[0], fx.charities[0], fx.treasuries[0]][i];
}

async function pinNextTs() {
  const last = await H.latestTs();
  const t = (clock > last ? clock : last) + 1n;
  await H.setNextTs(t);
  return t;
}

async function afterTx() {
  const last = await H.latestTs();
  if (last > clock) clock = last;
}

function chAddr(i, bias) {
  if (bias) return fx.charities[0].address;
  return i === 3 ? ethers.ZeroAddress : fx.charities[i].address;
}

function scaleOf(tok) {
  return tok === "T6" ? 10n ** 6n : 10n ** 18n;
}

function resolveAmount(mode, f, tok, now) {
  const c = m.tok[tok];
  const perTx = c.perTxCap > 0n ? c.perTxCap : 500n * scaleOf(tok);
  const min = c.minDonation;
  let vol = c.volume;
  if (now >= c.windowStart + DAY) vol = 0n;
  const remain = c.dailyCap > vol ? c.dailyCap - vol : 0n;
  switch (mode) {
    case "zero": return 0n;
    case "one": return 1n;
    case "minm1": return min > 0n ? min - 1n : 0n;
    case "min": return min;
    case "mid": return min + ((perTx > min ? perTx - min : 0n) * BigInt(f)) / 1_000_000n;
    case "cap": return perTx;
    case "capp1": return perTx + 1n;
    case "remain": return remain < perTx ? remain : perTx;
    case "remainp1": return (remain < perTx ? remain : perTx) + 1n;
    case "rand": return (2n * perTx * BigInt(f)) / 1_000_000n;
    case "max": return MAX_U256;
    default: throw new Error(mode);
  }
}

// ---------------------------------------------------------------- donation steps

async function readBalances(tok, who) {
  const out = {};
  for (const [k, a] of Object.entries(who)) {
    out[k] = tok === "NATIVE" ? await ethers.provider.getBalance(a) : await fx.tokenContracts[tok].balanceOf(a);
  }
  return out;
}

function findDonationEvent(receipt) {
  for (const log of receipt.logs) {
    try {
      const p = fx.donation.interface.parseLog(log);
      if (p && p.name === "DonationProcessed") return p.args;
    } catch {
      // not a DonationV3 log (token Transfer/Approval events share the receipt)
    }
  }
  return null;
}

async function stepErc20(a, idx) {
  const donor = fx.donors[a.actor];
  const tok = a.tok;
  const tokAddr = fx.addr[tok];
  const charity = chAddr(a.ch, a.ch0bias);
  const now = await pinNextTs();
  let amount = resolveAmount(a.mode, a.frac, tok, now);
  if (a.mode === "max" && a.variant <= 1) amount = MAX_U256;

  const bal = await fx.tokenContracts[tok].balanceOf(donor.address);
  // explicit tip
  let tip = 0n;
  if (a.variant <= 1) {
    switch (a.tipMode) {
      case "none": tip = 0n; break;
      case "small": tip = amount < MAX_U256 / 1_000_000n ? (amount * BigInt(a.tipFrac)) / 10_000_000n : 1n; break;
      case "eq": tip = amount; break;
      case "big": tip = (BigInt(a.tipFrac) + 1n) * 10n ** 20n; break;
      case "huge": tip = MAX_U256 - BigInt(a.tipFrac); break;
      case "overBal": tip = bal + 1n; break;
    }
  }

  // ---- predict
  let pred;
  const cause = a.variant % 2 === 0 ? a.cause : ZERO32;
  if (m.paused) pred = H.err("EnforcedPause()");
  if (!pred && (a.variant === 2 || a.variant === 3)) {
    if (amount !== 0n && a.pct > MAX_U256 / amount) pred = H.err("Panic(0x11)");
    else tip = (amount * a.pct) / BPS;
  }
  if (!pred && (a.variant === 4 || a.variant === 5)) {
    if (a.opt >= 3) pred = H.err(`InvalidTipOption(${a.opt})`);
    else {
      const r = [500n, 1000n, 2000n][a.opt];
      if (amount !== 0n && r > MAX_U256 / amount) pred = H.err("Panic(0x11)");
      else tip = (amount * r) / BPS;
    }
  }
  let caps;
  if (!pred) {
    const ce = H.predictCharity(m, charity);
    if (ce) pred = H.err(ce);
  }
  if (!pred) {
    caps = H.predictCaps(m, tok, tokAddr, amount, now);
    if (caps.err) pred = H.err(caps.err);
  }
  let fee, net, toTreasury, total;
  if (!pred) {
    if (amount !== 0n && m.feeRate > MAX_U256 / amount) pred = H.err("Panic(0x11)");
    else {
      fee = (amount * m.feeRate) / BPS;
      net = amount - fee;
      if (tip > MAX_U256 - fee) pred = H.err("Panic(0x11)");
      else if (tip > MAX_U256 - amount) pred = H.err("Panic(0x11)");
      else {
        toTreasury = fee + tip;
        total = amount + tip;
        if (bal < net) pred = H.err(`ERC20InsufficientBalance(${donor.address},${bal},${net})`);
        else if (toTreasury > 0n && bal - net < toTreasury)
          pred = H.err(`ERC20InsufficientBalance(${donor.address},${bal - net},${toTreasury})`);
        else pred = { ok: true };
      }
    }
  }

  // ---- send
  const sigs = [
    ["processDonation(address,address,uint256,uint256,bytes32)", [charity, tokAddr, amount, tip, cause]],
    ["processDonation(address,address,uint256,uint256)", [charity, tokAddr, amount, tip]],
    ["processDonationWithPercentageTip(address,address,uint256,uint256,bytes32)", [charity, tokAddr, amount, a.pct, cause]],
    ["processDonationWithPercentageTip(address,address,uint256,uint256)", [charity, tokAddr, amount, a.pct]],
    ["processDonationWithSuggestedTip(address,address,uint256,uint8,bytes32)", [charity, tokAddr, amount, a.opt, cause]],
    ["processDonationWithSuggestedTip(address,address,uint256,uint8)", [charity, tokAddr, amount, a.opt]],
  ];
  const [fn, args] = sigs[a.variant];
  const who = { donor: donor.address, charity, treasury: m.treasury, contract: await fx.donation.getAddress() };
  const before = pred.ok ? await readBalances(tok, who) : null;
  const ctx = { step: idx, a, amount, tip, now };
  const res = await H.send(fx.donation, donor, fn, args);
  await afterTx();
  tally("erc20", res.ok ? "ok" : res.reason);

  if (!res.ok && !pred.ok) {
    if (res.reason !== pred.err) fail("MODEL", `revert reason mismatch: got ${res.reason} expected ${pred.err}`, ctx);
    // P3 / P6 explicit restatements on the revert side
    if (!m.tok[tok].enabled && !String(res.reason).startsWith("TokenNotAllowed") && !m.paused && !H.predictCharity(m, charity)) {
      // only reachable via earlier checks (tip option / panic) — fine
    }
    return;
  }
  if (res.ok && !pred.ok) {
    // Classify by the property that was violated, most specific first.
    if (m.paused) fail("P6", "donation succeeded while paused", ctx);
    if (H.predictCharity(m, charity)) fail("P5", "donation to unregistered/inactive charity succeeded", ctx);
    if (!m.tok[tok].enabled) fail("P3", "donation with disabled/unconfigured token succeeded", ctx);
    if (amount < m.tok[tok].minDonation) fail("P4", "gross amount below minDonation accepted", ctx);
    if (amount > m.tok[tok].perTxCap) fail("P4", "amount above perTxCap accepted", ctx);
    if (pred.err.startsWith("ExceedsDailyCap")) fail("P4", "daily cap exceeded", ctx);
    fail("MODEL", `expected revert ${pred.err} but call succeeded`, ctx);
  }
  if (!res.ok && pred.ok) fail("MODEL", `expected success but reverted ${res.reason}`, ctx);

  // ---- success: check properties against observed effects
  const after = await readBalances(tok, who);
  const dCharity = after.charity - before.charity;
  const dTreasury = after.treasury - before.treasury;
  const dDonor = before.donor - after.donor;
  if (dCharity !== net) fail("P1", `charity received ${dCharity}, expected net ${net}`, ctx);
  if (dTreasury !== toTreasury) fail("P1", `treasury received ${dTreasury}, expected ${toTreasury}`, ctx);
  if (dCharity + dTreasury !== amount + tip) fail("P1", "netToCharity + totalToTreasury != charityAmount + platformTip", ctx);
  if (dDonor !== amount + tip) fail("P1", `donor paid ${dDonor}, expected ${amount + tip}`, ctx);
  if (after.contract !== 0n) fail("P1", `DonationV3 retains ${after.contract} of ${tok}`, ctx);
  if (net !== amount - (amount * 50n) / BPS && m.feeRate === 50n) fail("P2", "fee not 50 bps", ctx);

  const ev = findDonationEvent(res.receipt);
  if (!ev) fail("P7", "no DonationProcessed event", ctx);
  if (ev.causeId !== cause) fail("P7", `event causeId ${ev.causeId} != ${cause}`, ctx);
  if (ev.charity !== charity || ev.donor !== donor.address || ev.token !== tokAddr) fail("P5", "event routing mismatch", ctx);
  if (ev.charityAmount !== net || ev.platformTip !== toTreasury || ev.totalTaxDeductible !== total) fail("P1", "event amounts mismatch", ctx);
  const receipt = await fx.donation.getTaxReceipt(ev.donationId);
  if (receipt.causeId !== cause || receipt.charityAmount !== net || receipt.giveProtocolAmount !== toTreasury || receipt.primaryBeneficiary !== charity)
    fail("P7", "tax receipt mismatch", ctx);
  if (cause === ZERO32 && a.variant % 2 === 1) stats.causeZeroOverloadEvents++;
  if (cause !== ZERO32) stats.causeNonZeroEvents++;

  applyDonation(tok, charity, donor.address, amount, net, caps, now);
}

async function stepNative(a, idx) {
  const donor = fx.donors[a.actor];
  const charity = chAddr(a.ch, a.ch0bias);
  const now = await pinNextTs();
  let amount = resolveAmount(a.mode, a.frac, "NATIVE", now);
  const CEIL = 100n * 10n ** 18n;
  if (amount > CEIL) amount = CEIL;
  let tip = 0n;
  switch (a.tipMode) {
    case "none": tip = 0n; break;
    case "small": tip = (amount * BigInt(a.tipFrac)) / 10_000_000n; break;
    case "all": tip = amount; break;
    case "over": tip = amount + 1n; break;
  }
  const value = a.tipMode === "all" || a.tipMode === "over" ? amount : amount + tip;
  const cause = a.withCause ? a.cause : ZERO32;

  let pred;
  let caps;
  const charityAmount = value - (tip > value ? 0n : tip);
  if (m.paused) pred = H.err("EnforcedPause()");
  if (!pred) {
    const ce = H.predictCharity(m, charity);
    if (ce) pred = H.err(ce);
  }
  if (!pred && tip > value) pred = H.err(`InvalidAmount(${tip},Tip exceeds msg.value)`);
  if (!pred) {
    caps = H.predictCaps(m, "NATIVE", ethers.ZeroAddress, charityAmount, now);
    if (caps.err) pred = H.err(caps.err);
  }
  let fee, net, toTreasury;
  if (!pred) {
    fee = (charityAmount * m.feeRate) / BPS;
    net = charityAmount - fee;
    toTreasury = fee + tip;
    pred = { ok: true };
  }

  const fn = a.withCause ? "donateNative(address,uint256,bytes32)" : "donateNative(address,uint256)";
  const args = a.withCause ? [charity, tip, cause] : [charity, tip];
  const who = { charity, treasury: m.treasury, contract: await fx.donation.getAddress() };
  const before = pred.ok ? await readBalances("NATIVE", who) : null;
  const ctx = { step: idx, a, value, tip, now };
  const res = await H.send(fx.donation, donor, fn, args, { value });
  await afterTx();
  tally("native", res.ok ? "ok" : res.reason);

  if (!res.ok && !pred.ok) {
    if (res.reason !== pred.err) fail("MODEL", `native revert mismatch: got ${res.reason} expected ${pred.err}`, ctx);
    return;
  }
  if (res.ok && !pred.ok) {
    if (m.paused) fail("P6", "native donation succeeded while paused", ctx);
    if (H.predictCharity(m, charity)) fail("P5", "native donation to unregistered/inactive charity succeeded", ctx);
    if (!m.tok.NATIVE.enabled) fail("P3", "native donation with address(0) disabled succeeded", ctx);
    if (charityAmount < m.tok.NATIVE.minDonation || charityAmount > m.tok.NATIVE.perTxCap || pred.err.startsWith("ExceedsDailyCap"))
      fail("P4", "native cap/minimum violated", ctx);
    fail("MODEL", `expected native revert ${pred.err} but succeeded`, ctx);
  }
  if (!res.ok && pred.ok) fail("MODEL", `expected native success but reverted ${res.reason}`, ctx);

  const after = await readBalances("NATIVE", who);
  const dCharity = after.charity - before.charity;
  const dTreasury = after.treasury - before.treasury;
  if (dCharity !== net) fail("P1", `native charity got ${dCharity} expected ${net}`, ctx);
  if (dTreasury !== toTreasury) fail("P1", `native treasury got ${dTreasury} expected ${toTreasury}`, ctx);
  if (dCharity + dTreasury !== value) fail("P1", "native netToCharity + totalToTreasury != msg.value", ctx);
  if (after.contract !== 0n) fail("P1", `DonationV3 retains ${after.contract} wei`, ctx);
  const ev = findDonationEvent(res.receipt);
  if (!ev || ev.causeId !== cause) fail("P7", "native causeId mismatch", ctx);
  if (ev.totalTaxDeductible !== value || ev.token !== ethers.ZeroAddress) fail("P1", "native event amounts mismatch", ctx);
  if (cause === ZERO32 && !a.withCause) stats.causeZeroOverloadEvents++;
  if (cause !== ZERO32) stats.causeNonZeroEvents++;

  applyDonation("NATIVE", charity, donor.address, charityAmount, net, caps, now);
}

function applyDonation(tok, charity, donor, amount, net, caps, now) {
  const c = m.tok[tok];
  if (caps.newStart !== c.windowStart) stats.windowResets++;
  c.windowStart = caps.newStart;
  c.volume = caps.newVolume;
  m.totalReceived[charity] = (m.totalReceived[charity] || 0n) + net;
  const k = `${donor}|${charity}`;
  m.donations[k] = (m.donations[k] || 0n) + net;
  stats.successes[tok]++;
  // P4 (documented bucket form) — explicit restatement
  if (amount > c.perTxCap || amount < c.minDonation || c.volume > c.dailyCap) fail("P4", "bucket cap restatement failed", { tok, amount });
  // Strict sliding-window measurement (finding F1/F2; asserted in props/findings/)
  m.log.push({ tokKey: tok, ts: now, amount });
  const s = H.slidingSum(m, tok, now);
  stats.slidingWindow.checks++;
  if (s > c.dailyCap) {
    stats.slidingWindow.violations++;
    if (!stats.slidingWindow.first) stats.slidingWindow.first = { tok, ts: now.toString(), slidingSum: s.toString(), dailyCap: c.dailyCap.toString() };
  }
}

// ---------------------------------------------------------------- admin steps

function ownable(caller) {
  return H.err(`OwnableUnauthorizedAccount(${caller.address})`);
}

function buildCfg(a, tok) {
  const scale = scaleOf(tok);
  const perTx = a.perTxUnits * scale;
  const daily = { lt: perTx > 0n ? perTx - 1n : 0n, eq: perTx, x2: perTx * 2n, x5: perTx * 5n, x10: perTx * 10n }[a.dailyRel];
  const min = { zero: 0n, tiny: 1n, unit: scale, eqcap: perTx, gtcap: perTx + 1n }[a.minRel];
  return { enabled: a.enabled, perTxCap: perTx, dailyCap: daily, minDonation: min };
}

function cfgError(c) {
  if (!c.enabled) return null;
  if (c.perTxCap === 0n) return "InvalidAmount(0,Per-tx cap must be > 0)";
  if (c.dailyCap < c.perTxCap) return `InvalidAmount(${c.dailyCap},Daily cap must be >= per-tx cap)`;
  if (c.minDonation === 0n) return "InvalidAmount(0,Minimum donation must be > 0)";
  return null;
}

async function stepAdmin(a, idx) {
  const caller = callerSigner(a.caller ?? 0);
  const isOwner = caller.address === fx.gov.address;
  const ctx = { step: idx, a };
  let pred, res, apply = () => {};
  await pinNextTs();

  switch (a.t) {
    case "pause":
    case "unpause": {
      if (!isOwner) pred = H.err(`NotPauser(${caller.address})`);
      else if (a.t === "pause" && m.paused) pred = H.err("EnforcedPause()");
      else if (a.t === "unpause" && !m.paused) pred = H.err("ExpectedPause()");
      else pred = { ok: true };
      apply = () => { m.paused = a.t === "pause"; };
      res = await H.send(fx.donation, caller, a.t, []);
      break;
    }
    case "cfg": {
      const toks = a.form === "batch2" || a.form === "mismatch" ? [a.tok, a.tok2] : [a.tok];
      const cfgs = toks.map((t) => buildCfg(a, t));
      const tuples = cfgs.map((c) => ({ ...c, dailyWindowStart: 0n, dailyVolume: 0n }));
      if (!isOwner) pred = ownable(caller);
      else if (a.form === "mismatch") pred = H.err(`InvalidAmount(2,Token/config length mismatch)`);
      else {
        const e = cfgs.map(cfgError).find((x) => x);
        pred = e ? H.err(e) : { ok: true };
      }
      apply = () => {
        toks.forEach((t, i) => { m.tok[t] = { ...m.tok[t], ...cfgs[i] }; });
      };
      if (a.form === "single") {
        const c = cfgs[0];
        res = await H.send(fx.donation, caller, "setTokenConfig", [fx.addr[a.tok], c.enabled, c.perTxCap, c.dailyCap, c.minDonation]);
      } else if (a.form === "mismatch") {
        res = await H.send(fx.donation, caller, "setTokenConfigs", [toks.map((t) => fx.addr[t]), [tuples[0]]]);
      } else {
        res = await H.send(fx.donation, caller, "setTokenConfigs", [toks.map((t) => fx.addr[t]), tuples]);
      }
      break;
    }
    case "fee": {
      if (!isOwner) pred = ownable(caller);
      else if (a.rate > MAX_FEE_RATE) pred = H.err(`InvalidFeeRate(${a.rate})`);
      else pred = { ok: true };
      apply = () => { m.feeRate = a.rate; m.feeChangedByOwner = true; };
      res = await H.send(fx.donation, caller, "updatePlatformFeeRate", [a.rate]);
      break;
    }
    case "treasury": {
      const to = a.to === 2 ? ethers.ZeroAddress : fx.treasuries[a.to].address;
      if (!isOwner) pred = ownable(caller);
      else if (to === ethers.ZeroAddress) pred = H.err("Error(Invalid treasury address)");
      else pred = { ok: true };
      apply = () => { m.treasury = to; };
      res = await H.send(fx.donation, caller, "updateTreasury", [to]);
      break;
    }
    case "reg": {
      const c1 = a.ch === 3 ? ethers.ZeroAddress : fx.charities[a.ch].address;
      const c2 = a.ch2 === 3 ? ethers.ZeroAddress : fx.charities[a.ch2].address;
      if (a.op === "register") {
        if (!isOwner) pred = ownable(caller);
        else if (c1 === ethers.ZeroAddress) pred = H.err("Error(Invalid charity address)");
        else if (m.ch[c1]?.registered) pred = H.err("Error(Charity already registered)");
        else pred = { ok: true };
        apply = () => { m.ch[c1] = { registered: true, active: true }; };
        res = await H.send(fx.registry, caller, "registerCharity", [c1]);
      } else if (a.op === "registerBatch") {
        pred = isOwner ? { ok: true } : ownable(caller);
        apply = () => {
          for (const c of [c1, c2]) if (c !== ethers.ZeroAddress && !m.ch[c]?.registered) m.ch[c] = { registered: true, active: true };
        };
        res = await H.send(fx.registry, caller, "registerCharities", [[c1, c2]]);
      } else {
        if (!isOwner) pred = ownable(caller);
        else if (!m.ch[c1]?.registered) pred = H.err(`CharityNotRegistered(${c1})`);
        else pred = { ok: true };
        apply = () => { m.ch[c1].active = a.status; };
        res = await H.send(fx.registry, caller, "updateCharityStatus", [c1, a.status]);
      }
      break;
    }
    case "admin": {
      // Owner-side ownership changes are excluded from the random sequence (they end the run's
      // governance model); they are exercised in the dedicated timelock test below.
      const c = isOwner ? fx.donors[0] : caller;
      const target = a.zero ? ethers.ZeroAddress : fx.outsiders[0].address;
      if (a.op === "setCharityRegistry") {
        if (!isOwner) pred = ownable(caller);
        else if (a.zero) pred = H.err("Error(Invalid registry address)");
        else pred = H.err("Error(Registry already set)");
        res = await H.send(fx.donation, caller, "setCharityRegistry", [target === ethers.ZeroAddress ? target : fx.addr.T18]);
      } else {
        pred = ownable(c);
        const contract = a.op.startsWith("reg") ? fx.registry : fx.donation;
        const fn = a.op.replace(/^reg/, "").replace(/^./, (x) => x.toLowerCase());
        res = await H.send(contract, c, fn, fn === "transferOwnership" ? [target] : []);
      }
      break;
    }
    default:
      throw new Error(a.t);
  }
  await afterTx();
  tally(a.t, res.ok ? "ok" : res.reason);
  if (res.ok !== !!pred.ok) {
    if (res.ok && !isOwner) fail("P6", `non-owner ${a.t} succeeded`, ctx);
    if (res.ok && a.t === "fee") fail("P2", `fee rate ${a.rate} accepted (> MAX_FEE_RATE)`, ctx);
    if (res.ok && a.t === "cfg") fail("P4", `invalid token config accepted`, ctx);
    fail("MODEL", `${a.t}: got ${res.ok ? "ok" : res.reason}, expected ${pred.ok ? "ok" : pred.err}`, ctx);
  }
  if (!res.ok && res.reason !== pred.err) fail("MODEL", `${a.t}: revert ${res.reason} != ${pred.err}`, ctx);
  if (res.ok) apply();
}

async function stepWarp(a) {
  if (a.kind === "secs") clock += a.secs;
  else {
    const c = m.tok[a.tok];
    const target = c.windowStart + DAY + BigInt(a.off);
    if (target - 1n > clock) clock = target - 1n;
  }
  tally("warp", "ok");
}

// ---------------------------------------------------------------- global invariants (after every step)

async function checkState(idx) {
  const d = fx.donation;
  const ctx = { step: idx };
  const rate = await d.platformFeeRate();
  if (rate > MAX_FEE_RATE) fail("P2", `platformFeeRate ${rate} > MAX_FEE_RATE`, ctx);
  if (!m.feeChangedByOwner && rate !== 50n) fail("P2", `platformFeeRate ${rate} != 50 without an owner update`, ctx);
  if (rate !== m.feeRate) fail("MODEL", `fee ${rate} != model ${m.feeRate}`, ctx);
  if ((await d.owner()) !== fx.gov.address) fail("P6", "DonationV3 owner changed", ctx);
  if ((await fx.registry.owner()) !== fx.gov.address) fail("P6", "CharityRegistry owner changed", ctx);
  if ((await d.paused()) !== m.paused) fail("P6", "paused flag != model", ctx);
  if ((await d.giveProtocolTreasury()) !== m.treasury) fail("P6", "treasury != model", ctx);
  if ((await d.charityRegistry()) !== (await fx.registry.getAddress())) fail("P6", "registry repointed", ctx);
  for (const k of H.TOKENS) {
    const c = await d.tokenConfigs(fx.addr[k]);
    const e = m.tok[k];
    if (c.enabled !== e.enabled || c.perTxCap !== e.perTxCap || c.dailyCap !== e.dailyCap || c.minDonation !== e.minDonation)
      fail("MODEL", `tokenConfig ${k} params drift`, ctx);
    if (c.dailyWindowStart !== e.windowStart || c.dailyVolume !== e.volume) fail("P4", `tokenConfig ${k} window state drift`, { ...ctx, onchain: [c.dailyWindowStart, c.dailyVolume], model: [e.windowStart, e.volume] });
    if (k !== "NATIVE") {
      if ((await fx.tokenContracts[k].balanceOf(await d.getAddress())) !== 0n) fail("P1", `contract holds ${k}`, ctx);
    }
  }
  if ((await ethers.provider.getBalance(await d.getAddress())) !== 0n) fail("P1", "contract holds native", ctx);
  for (const ch of [...fx.charities.map((c) => c.address), ethers.ZeroAddress]) {
    const st = m.ch[ch] || { registered: false, active: false };
    const [r, w, act] = await fx.registry.getCharityInfo(ch);
    if (r !== st.registered || act !== (st.registered && st.active)) fail("P5", `registry state drift for ${ch}`, ctx);
    if (r && w !== ch) fail("P5", "registered wallet != charity identity", ctx);
    if (act && !r) fail("P5", "active but not registered", ctx);
    if ((await d.totalReceived(ch)) !== (m.totalReceived[ch] || 0n)) fail("P1", `totalReceived drift for ${ch}`, ctx);
  }
}

// ---------------------------------------------------------------- campaign

describe("GIV-1045 · DonationV3 property campaign (fast-check model-based)", function () {
  before(async function () {
    fx = await H.deployFixture();
    snap = await network.provider.send("evm_snapshot", []);
  });

  it(`P1–P7 + MODEL hold over ${env.runs} runs × ≤${env.steps} steps (seed ${env.seed})`, async function () {
    const t0 = Date.now();
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: env.steps, size: "max" }), async (actions) => {
        await network.provider.send("evm_revert", [snap]);
        snap = await network.provider.send("evm_snapshot", []);
        m = H.initialModel(fx);
        clock = await H.latestTs();
        stats.runs++;
        for (let i = 0; i < actions.length; i++) {
          const a = actions[i];
          stats.steps++;
          if (a.t === "erc20") await stepErc20(a, i);
          else if (a.t === "native") await stepNative(a, i);
          else if (a.t === "warp") await stepWarp(a);
          else if (a.t === "burst") {
            for (let k = 0; k < a.n; k++) {
              const sub = a.tok === "NATIVE"
                ? { t: "native", actor: a.actor, ch: 0, ch0bias: true, mode: a.mode, frac: a.frac, tipMode: "small", tipFrac: a.frac, withCause: true, cause: a.cause }
                : { t: "erc20", actor: a.actor, tok: a.tok, ch: 0, ch0bias: true, mode: a.mode, frac: a.frac, tipMode: "small", tipFrac: a.frac, variant: k % 6, cause: a.cause, pct: 500n, opt: k % 3 };
              if (sub.t === "native") await stepNative(sub, i);
              else await stepErc20(sub, i);
              await checkState(i);
            }
          }
          else await stepAdmin(a, i);
          await checkState(i);
        }
      }),
      { numRuns: env.runs, seed: env.seed, verbose: 1 },
    );
    stats.seconds = Math.round((Date.now() - t0) / 1000);
    stats.seed = env.seed;
    stats.config = { runs: env.runs, maxSteps: env.steps };
    console.log(JSON.stringify(stats, null, 1));
    if (env.statsDir) {
      fs.mkdirSync(env.statsDir, { recursive: true });
      fs.writeFileSync(path.join(env.statsDir, `donationv3-seed${env.seed}.json`), JSON.stringify(stats, null, 1));
    }
    // Sanity: the campaign must actually reach the interesting states, not just revert.
    expect(stats.successes.T18 + stats.successes.T6).to.be.greaterThan(0);
    expect(stats.successes.NATIVE).to.be.greaterThan(0);
    expect(stats.windowResets).to.be.greaterThan(0);
  });
});
