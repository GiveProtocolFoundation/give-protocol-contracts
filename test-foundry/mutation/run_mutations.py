#!/usr/bin/env python3
"""GIV-1045 mutation check: prove the Foundry V2 invariants can fail.

For each mutant: copy the repo (without node_modules/build output) into a scratch directory
OUTSIDE the repository, apply exactly one source mutation there, run the Foundry suite
(test-foundry/, default short profile) against the mutated copy, and record which tests/invariants
failed. The working tree is never modified; the script aborts if contracts/ changes.

Requires `forge` on PATH (FOUNDRY_SOLC may point at a local solc 0.8.22).
Usage (from the repo root):
  python3 test-foundry/mutation/run_mutations.py [--runs 32] [--depth 64] [--seed 0x...] [--out FILE] [ids...]
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

# (id, description, file, exact old text, new text, forge --match-contract regex)
MAIN = "DonationV3Invariants|DonationV3Adversarial|Governance"
REG = "CharityRegistryInvariants|Governance"
MUTANTS = [
    ("M1", "wrong fee math: ERC20 fee divides by 1000 instead of BASIS_POINTS (10x fee)",
     "contracts/DonationV3.sol",
     "uint256 mandatoryFee = (charityAmount * platformFeeRate) / BASIS_POINTS;\n        uint256 netToCharity = charityAmount - mandatoryFee;\n        uint256 totalToTreasury = mandatoryFee + platformTip;\n        uint256 totalAmount",
     "uint256 mandatoryFee = (charityAmount * platformFeeRate) / 1000;\n        uint256 netToCharity = charityAmount - mandatoryFee;\n        uint256 totalToTreasury = mandatoryFee + platformTip;\n        uint256 totalAmount", MAIN),
    ("M2", "per-tx cap check removed",
     "contracts/DonationV3.sol",
     "if (amount > cfg.perTxCap) {\n            revert ExceedsPerTxCap(token, amount, cfg.perTxCap);\n        }",
     "", MAIN),
    ("M3", "deny-by-default removed: the enabled gate only (minDonation==0 defence left in place)",
     "contracts/DonationV3.sol",
     "if (!cfg.enabled) {\n            revert TokenNotAllowed(token);\n        }",
     "", MAIN),
    ("M3b", "deny-by-default removed: enabled gate AND the minDonation==0 defence",
     "contracts/DonationV3.sol",
     "if (!cfg.enabled) {\n            revert TokenNotAllowed(token);\n        }\n        // Defense-in-depth: an unmigrated/unconfigured token must never operate\n        // with an implicit zero minimum.\n        if (cfg.minDonation == 0) {\n            revert InvalidAmount(0, \"Token minimum not configured\");\n        }",
     "", MAIN),
    ("M4", "off-by-one in the 24h window reset (>= becomes >)",
     "contracts/DonationV3.sol",
     "if (block.timestamp >= cfg.dailyWindowStart + CAP_WINDOW) {",
     "if (block.timestamp > cfg.dailyWindowStart + CAP_WINDOW) {", MAIN),
    ("M5", "minimum checked off-by-one (< becomes <=)",
     "contracts/DonationV3.sol",
     "if (amount < cfg.minDonation) {",
     "if (amount <= cfg.minDonation) {", MAIN),
    ("M6", "native path drops the tip from the treasury transfer (value stuck in contract)",
     "contracts/DonationV3.sol",
     "uint256 netToCharity = charityAmount - mandatoryFee;\n        uint256 totalToTreasury = mandatoryFee + platformTip;\n\n        // Generate donation ID\n        uint256 nonce = ++_donationNonce;\n        bytes32 donationId = keccak256(\n            abi.encode(msg.sender, charity, msg.value",
     "uint256 netToCharity = charityAmount - mandatoryFee;\n        uint256 totalToTreasury = mandatoryFee;\n\n        // Generate donation ID\n        uint256 nonce = ++_donationNonce;\n        bytes32 donationId = keccak256(\n            abi.encode(msg.sender, charity, msg.value", MAIN),
    ("M7", "whenNotPaused removed from donateNative(address,uint256,bytes32)",
     "contracts/DonationV3.sol",
     "    ) public payable nonReentrant whenNotPaused {\n        _donateNative(charity, platformTip, causeId);",
     "    ) public payable nonReentrant {\n        _donateNative(charity, platformTip, causeId);", MAIN),
    ("M8", "explicit-causeId processDonation drops causeId (emits bytes32(0))",
     "contracts/DonationV3.sol",
     "    ) public nonReentrant whenNotPaused {\n        _processDonation(charity, token, charityAmount, platformTip, causeId);",
     "    ) public nonReentrant whenNotPaused {\n        _processDonation(charity, token, charityAmount, platformTip, bytes32(0));", MAIN),
    ("M9", "active-charity check removed (deactivated charities can receive)",
     "contracts/DonationV3.sol",
     "if (!charityRegistry.isActive(charity)) {\n            revert CharityNotActive(charity);\n        }",
     "", MAIN),
    ("M10", "onlyOwner removed from setTokenConfig",
     "contracts/DonationV3.sol",
     "        uint256 minDonation\n    ) external onlyOwner {\n        _setTokenConfig(token, enabled, perTxCap, dailyCap, minDonation);",
     "        uint256 minDonation\n    ) external {\n        _setTokenConfig(token, enabled, perTxCap, dailyCap, minDonation);",
     MAIN),
    ("M11", "CharityRegistry.updateCharityStatus loses onlyOwner",
     "contracts/CharityRegistry.sol",
     "function updateCharityStatus(address charityAddress, bool newStatus) external onlyOwner {",
     "function updateCharityStatus(address charityAddress, bool newStatus) external {",
     REG),
    ("M12", "updatePlatformFeeRate upper bound removed",
     "contracts/DonationV3.sol",
     "if (newFeeRate > MAX_FEE_RATE) {\n            revert InvalidFeeRate(newFeeRate);\n        }",
     "", MAIN),
    ("M13", "token re-config resets the daily volume (finding F2 reintroduced)",
     "contracts/DonationV3.sol",
     "        cfg.minDonation = minDonation;\n",
     "        cfg.minDonation = minDonation;\n        cfg.dailyWindowStart = 0;\n        cfg.dailyVolume = 0;\n", MAIN),
    ("M14", "onlyPauser removed from pause",
     "contracts/DonationV3.sol",
     "function pause() external onlyPauser {", "function pause() external {", MAIN),
    ("M15", "onlyOwner removed from setPauser",
     "contracts/DonationV3.sol",
     "function setPauser(address newPauser) external onlyOwner {", "function setPauser(address newPauser) external {", MAIN),
    ("M16", "DonationV3.renounceOwnership works again (observation O1 reintroduced)",
     "contracts/DonationV3.sol",
     "    function renounceOwnership() public view override onlyOwner {\n        revert RenounceDisabled();",
     "    function renounceOwnership() public override onlyOwner {\n        _transferOwnership(address(0));", MAIN),
    ("M17", "CharityRegistry.renounceOwnership works again (observation O1 reintroduced)",
     "contracts/CharityRegistry.sol",
     "    function renounceOwnership() public view override onlyOwner {\n        revert RenounceDisabled();",
     "    function renounceOwnership() public override onlyOwner {\n        _transferOwnership(address(0));", MAIN),
]

IGNORE = shutil.ignore_patterns("node_modules", "artifacts", "artifacts-fuzz", "cache", "cache-fuzz", "out-foundry", "cache-foundry", "coverage", ".git")


def contracts_fingerprint():
    out = subprocess.run(["git", "status", "--porcelain", "--", "contracts"], cwd=REPO, capture_output=True, text=True)
    return out.stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=32)
    ap.add_argument("--depth", type=int, default=64)
    ap.add_argument("--seed", default="0x4749562d31303435")
    ap.add_argument("--out", default="")
    ap.add_argument("ids", nargs="*")
    args = ap.parse_args()

    before = contracts_fingerprint()
    if before.strip():
        sys.exit(f"refusing to run: contracts/ is not clean in {REPO}:\n{before}")

    scratch_root = tempfile.mkdtemp(prefix="giv1045-mutants-")
    results = []
    for mid, desc, rel, old, new, tests in MUTANTS:
        if args.ids and mid not in args.ids:
            continue
        work = os.path.join(scratch_root, mid)
        shutil.copytree(REPO, work, ignore=IGNORE, symlinks=True)
        os.symlink(os.path.join(REPO, "node_modules"), os.path.join(work, "node_modules"))
        path = os.path.join(work, rel)
        src = open(path).read()
        n = src.count(old)
        if n != 1:
            results.append({"id": mid, "description": desc, "status": "MUTATION-NOT-APPLIED", "matches": n})
            print(f"{mid}: mutation text matched {n} times, skipped", flush=True)
            continue
        open(path, "w").write(src.replace(old, new))
        env = dict(os.environ, FOUNDRY_INVARIANT_RUNS=str(args.runs), FOUNDRY_INVARIANT_DEPTH=str(args.depth), FOUNDRY_PROFILE="default")
        t0 = time.time()
        proc = subprocess.run(["forge", "test", "--fuzz-seed", args.seed, "--match-contract", tests],
                              cwd=work, env=env, capture_output=True, text=True)
        log = proc.stdout + proc.stderr
        if os.environ.get("MUT_LOGDIR"):
            os.makedirs(os.environ["MUT_LOGDIR"], exist_ok=True)
            open(os.path.join(os.environ["MUT_LOGDIR"], f"{mid}.log"), "w").write(log)
        fails = list(set(re.findall(r"^\[FAIL(?:: (.*))?\] ((?:invariant|test)\w*)", log, re.M)))
        failed_tests = {t for _, t in fails}
        # single-invariant suites print "[FAIL: reason]" and the name on the next line; the JSON
        # failure events carry both reliably
        for ev in re.findall(r'\{"timestamp":\d+,"event":"failure","invariant":"(\w+)"[^\n]*?"reason":"([^"]*)"\}', log):
            failed_tests.add(ev[0])
            fails.append((ev[1], ev[0]))
        for r, t in re.findall(r"^\[FAIL(?:: (.*))?\]\s*\n\s*((?:invariant|test)\w*)", log, re.M):
            failed_tests.add(t)
            fails.append((r, t))
        failed_tests = sorted(failed_tests)
        reasons = sorted({r for r, _ in fails if r})
        shrunk = re.findall(r"\(original: (\d+), shrunk: (\d+)\)", log)
        if "Compiler run failed" in log or "Error (" in log and not fails:
            status = "COMPILE-ERROR"
        else:
            status = "KILLED" if failed_tests else ("SURVIVED" if proc.returncode == 0 else "ERROR")
        results.append({
            "id": mid, "description": desc, "file": rel, "suites": tests, "status": status,
            "failedTests": failed_tests, "reasons": reasons[:6],
            "shrunkSequences": [f"{a}->{b}" for a, b in shrunk][:4],
            "seconds": round(time.time() - t0),
        })
        labels = failed_tests
        print(f"{mid}: {status} by {labels} ({round(time.time() - t0)}s)", flush=True)
        shutil.rmtree(work, ignore_errors=True)

    after = contracts_fingerprint()
    assert after == before, "contracts/ changed during the mutation run — investigate!"
    summary = {"tool": subprocess.run(["forge", "--version"], capture_output=True, text=True).stdout.splitlines()[0], "invariantRuns": args.runs, "invariantDepth": args.depth, "fuzzRuns": 256, "seed": args.seed, "scratch": "tempdir outside repo (deleted)", "results": results}
    if args.out:
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        json.dump(summary, open(args.out, "w"), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
