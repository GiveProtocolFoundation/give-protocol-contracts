// GIV-1045: Hardhat config for the SUPPLEMENTARY fast-check property suite (props/).
// This is a fallback/cross-check only and is NOT the ac-2 evidence: the primary campaign is the
// Foundry invariant suite in test-foundry/ (see docs/audit-prep/V2_FUZZ_REPORT.md).
//
// Reuses the main config (same solc 0.8.22, optimizer 200 runs) but compiles from props/contracts
// (which imports the frozen V2 contracts read-only), writes to separate cache/artifacts folders,
// and runs tests from props/test. Default `npm test` never loads this file or anything under props/.
//
//   npm run test:props                 # FUZZ_RUNS / FUZZ_STEPS / FUZZ_SEED env vars
//   npm run test:props:findings        # open findings F1/F2, expected to fail
const base = require("./hardhat.config.cjs");

module.exports = {
  ...base,
  networks: {
    hardhat: {
      chainId: 31337,
      mining: { auto: true },
    },
  },
  paths: {
    sources: "./props/contracts",
    tests: "./props/test",
    cache: "./cache-props",
    artifacts: "./artifacts-props",
  },
  gasReporter: { enabled: false },
  mocha: { timeout: 0 },
};
