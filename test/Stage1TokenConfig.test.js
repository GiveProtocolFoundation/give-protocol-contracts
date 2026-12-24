const { expect } = require("chai");
const {
  STAGE1_TOKEN_CONFIGS,
  stage1TokenConfigFor,
  V2_TESTNET_NETWORKS,
  v2TestnetTokenConfigFor,
} = require("../scripts/stage1-token-config.cjs");

/**
 * Unit tests for the deploy-universal Stage-1 token-config resolver — the
 * "MOCK" resolution, the "refuse to deploy" guard, and the struct encoding
 * (now including the per-token gross minimum, `minDonation`).
 */
describe("stage1-token-config", () => {
  it("resolves MOCK to the deployed MockERC20 for testnets", () => {
    const mock = "0xMock000000000000000000000000000000000000";
    const { tokens, configs } = stage1TokenConfigFor("baseSepolia", mock);
    expect(tokens).to.deep.equal([mock]);
    expect(configs).to.have.length(1);
    expect(configs[0]).to.deep.equal({
      enabled: true,
      perTxCap: 1000000000000000000000000n,
      dailyCap: 5000000000000000000000000n,
      dailyWindowStart: 0n,
      dailyVolume: 0n,
      minDonation: 1000000000000000n,
    });
  });

  it("throws when a MOCK config is requested without a MockERC20 address", () => {
    expect(() => stage1TokenConfigFor("baseSepolia", null)).to.throw(/no MockERC20 was deployed/);
  });

  it("refuses to deploy a chain with no reviewed config", () => {
    expect(() => stage1TokenConfigFor("moonbeam", null)).to.throw(/No Stage-1 token config for moonbeam/);
  });

  it("resolves a multi-token mainnet config (arbitrum: WETH + DAI + ARB + USDC + USDT)", () => {
    const { tokens, configs } = stage1TokenConfigFor("arbitrum", null);
    expect(tokens).to.have.length(5);
    expect(configs).to.have.length(5);
    expect(tokens[2]).to.equal("0x912CE59144191C1204E64559FE8253a0e49E6548"); // ARB
    expect(configs[2].perTxCap).to.equal(3048780400000000000000n);
    expect(configs[2].dailyCap).to.equal(15243902400000000000000n);
    expect(configs[2].minDonation).to.equal(1000000000000000n); // 18dp → 0.001 token
  });

  it("encodes 6-decimal stablecoins (USDC/USDT) with 6-dp caps and a $1 minimum", () => {
    const { tokens, configs } = stage1TokenConfigFor("optimism", null);
    expect(tokens).to.deep.equal([
      "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", // USDC (native)
      "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", // USDT
    ]);
    expect(configs[0]).to.deep.equal({
      enabled: true,
      perTxCap: 500000000n, // $500
      dailyCap: 2500000000n, // $2,500
      dailyWindowStart: 0n,
      dailyVolume: 0n,
      minDonation: 1000000n, // $1
    });
    expect(configs[1].perTxCap).to.equal(500000000n);
    expect(configs[1].dailyCap).to.equal(2500000000n);
    expect(configs[1].minDonation).to.equal(1000000n);
  });

  it("has an entry for every configured chain and none for the unsupported mainnets", () => {
    expect(Object.keys(STAGE1_TOKEN_CONFIGS).sort()).to.deep.equal(
      ["arbitrum", "avalanche", "base", "baseSepolia", "ethereum", "moonbase", "optimism", "optimismSepolia", "polygon"].sort(),
    );
  });
});

describe("v2TestnetTokenConfigFor", () => {
  const mock18 = "0x1000000000000000000000000000000000000001";
  const mock6 = "0x2000000000000000000000000000000000000002";
  const zero = "0x0000000000000000000000000000000000000000";

  it("covers all 6 launch testnets plus hardhat", () => {
    expect([...V2_TESTNET_NETWORKS].sort()).to.deep.equal([
      "arbitrumSepolia",
      "avalancheFuji",
      "baseSepolia",
      "ethereumSepolia",
      "hardhat",
      "optimismSepolia",
      "polygonAmoy",
    ]);
  });

  it("returns exact V2 caps and minimums for 18-dp mock, 6-dp mock, and native coin", () => {
    for (const net of V2_TESTNET_NETWORKS) {
      const { tokens, configs, summary } = v2TestnetTokenConfigFor(net, mock18, mock6);
      expect(tokens).to.deep.equal([mock18, mock6, zero]);
      expect(configs).to.have.length(3);
      expect(summary).to.have.length(3);

      // 18-decimal mock: 500/tx, 2,500/24h, min 0.001
      expect(configs[0]).to.deep.equal({
        enabled: true,
        perTxCap: 500000000000000000000n,
        dailyCap: 2500000000000000000000n,
        dailyWindowStart: 0n,
        dailyVolume: 0n,
        minDonation: 1000000000000000n,
      });

      // 6-decimal mock: 500/tx, 2,500/24h, min 1
      expect(configs[1]).to.deep.equal({
        enabled: true,
        perTxCap: 500000000n,
        dailyCap: 2500000000n,
        dailyWindowStart: 0n,
        dailyVolume: 0n,
        minDonation: 1000000n,
      });

      // Native coin (address(0)): 0.01/tx, 0.05/24h, min 0.001
      expect(configs[2]).to.deep.equal({
        enabled: true,
        perTxCap: 10000000000000000n,
        dailyCap: 50000000000000000n,
        dailyWindowStart: 0n,
        dailyVolume: 0n,
        minDonation: 1000000000000000n,
      });
    }
  });

  it("refuses mainnets and moonbase", () => {
    for (const bad of ["base", "optimism", "ethereum", "arbitrum", "polygon", "avalanche", "moonbase", "moonbeam"]) {
      expect(() => v2TestnetTokenConfigFor(bad, mock18, mock6)).to.throw(/not an allowed V2 testnet/);
    }
  });

  it("rejects missing, zero, or duplicate mock token addresses", () => {
    expect(() => v2TestnetTokenConfigFor("baseSepolia", null, mock6)).to.throw(/18-decimal/);
    expect(() => v2TestnetTokenConfigFor("baseSepolia", zero, mock6)).to.throw(/18-decimal/);
    expect(() => v2TestnetTokenConfigFor("baseSepolia", mock18, zero)).to.throw(/6-decimal/);
    expect(() => v2TestnetTokenConfigFor("baseSepolia", mock18, mock18)).to.throw(/must differ/);
  });

  it("leaves legacy stage1TokenConfigFor untouched for existing networks", () => {
    const legacy = stage1TokenConfigFor("baseSepolia", mock18);
    expect(legacy.tokens).to.deep.equal([mock18]);
    expect(legacy.configs[0].perTxCap).to.equal(1000000000000000000000000n);
  });
});
