/**
 * live-upgrade.cjs — DurationDonation V1 → V2 live upgrade + CharityRegistry
 * migration for the 5 mainnet proxies, executed through each chain's 72h
 * TimelockController.
 *
 * This script is deliberately read-only unless you pass `schedule` / `execute`
 * / `deploy-*`, and those commands refuse to sign with any key other than the
 * recorded proposer (schedule) or executor (execute) for that chain.
 *
 * Commands (chain key is the first argument, e.g. `base`, `polygon`):
 *   node scripts/live-upgrade.cjs status [chain|all]
 *   node scripts/live-upgrade.cjs validate [chain]
 *   node scripts/live-upgrade.cjs plan [chain]
 *   node scripts/live-upgrade.cjs deploy-impl [chain]
 *   node scripts/live-upgrade.cjs deploy-registry [chain]
 *   node scripts/live-upgrade.cjs schedule [chain]
 *   node scripts/live-upgrade.cjs execute [chain]
 *   node scripts/live-upgrade.cjs verify [chain]
 *
 * Platform-fee op (GIV-1061; separate from the upgrade chain, no predecessor):
 *   node scripts/live-upgrade.cjs fee-preflight [chain|all]   read-only checks + ETA + gas
 *   node scripts/live-upgrade.cjs fee-plan [chain|all]        calldata + op id, no signing
 *   node scripts/live-upgrade.cjs fee-schedule [chain]        signer = recorded proposer
 *   node scripts/live-upgrade.cjs fee-execute [chain]         signer = recorded executor, after 72h
 *   node scripts/live-upgrade.cjs fee-verify [chain|all]      read-only: platformFeeRate() == target
 *   Target and expected-current values come from `platformFee` in upgrade-config.json.
 *
 * Operation chain (order is enforced on-chain via TimelockController
 * predecessors, so an op cannot execute before the previous one is done):
 *   1. upgradeToAndCall(newImpl, initializeV2(tokens, configs))  — install Stage-1 caps + allowlist
 *   2. setCharityRegistry(registry)                               — wire the standalone registry
 *   3. registerCharities(registry, charityList)                    — migrate the vetted charity set
 *
 * Config: deployments/upgrade-config.json (chain addresses + signer
 * expectations). Token configs and the charity list live in the same file and
 * are EMPTY by default — `schedule` refuses to run until the operator fills
 * them in (see deployments/upgrade-config.example.json).
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require(path.join(__dirname, "..", "node_modules", "ethers"));

const ROOT = path.join(__dirname, "..");
const CONFIG_PATH = path.join(ROOT, "deployments", "upgrade-config.json");

const ARTIFACTS = {
  DurationDonation: require(path.join(
    ROOT,
    "artifacts/contracts/DurationDonation.sol/DurationDonation.json",
  )),
  CharityRegistry: require(path.join(
    ROOT,
    "artifacts/contracts/CharityRegistry.sol/CharityRegistry.json",
  )),
  TimelockController: require(path.join(
    ROOT,
    "artifacts/@openzeppelin/contracts/governance/TimelockController.sol/TimelockController.json",
  )),
};

const EIP1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const MIN_DELAY = 259200n; // 72 hours
const SALT_PREFIX = "give-protocol-upgrade-v2";
const DONATION_SIMULATION_WEI = 1_000_000_000_000_000n; // 0.001 ETH == MINIMUM_DONATION

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Derive the OZ TimelockController operation id.
 * @returns {string} bytes32 hex
 */
function opId(params) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "bytes", "bytes32", "bytes32"],
      [params.target, params.value, params.data, params.predecessor, params.salt],
    ),
  );
}

/**
 * Encode initializeV2(tokens, configs). configs are full TokenConfig structs:
 * { enabled, perTxCap, dailyCap, dailyWindowStart, dailyVolume }.
 */
function buildInitializeV2Data(iface, tokens, configs) {
  return iface.encodeFunctionData("initializeV2", [tokens, configs]);
}

/** Encode upgradeToAndCall(impl, initData). */
function buildUpgradeData(iface, impl, initData) {
  return iface.encodeFunctionData("upgradeToAndCall", [impl, initData]);
}

/** Encode setCharityRegistry(registry). */
function buildSetRegistryData(iface, registry) {
  return iface.encodeFunctionData("setCharityRegistry", [registry]);
}

/** Encode registerCharities(address[]). */
function buildRegisterData(iface, list) {
  return iface.encodeFunctionData("registerCharities", [list]);
}

/**
 * Build the three chained ops for a chain. Order enforced by predecessor.
 * @returns {Array<{name, target, value, data, predecessor, salt, id}>}
 */
function buildOps({ chain, proxy, registry, impl, tokens, configs, charities }) {
  const dd = new ethers.Interface(ARTIFACTS.DurationDonation.abi);
  const cr = new ethers.Interface(ARTIFACTS.CharityRegistry.abi);

  const initData = buildInitializeV2Data(dd, tokens, configs);
  const upgradeData = buildUpgradeData(dd, impl, initData);
  const setRegistryData = buildSetRegistryData(dd, registry);
  const registerData = buildRegisterData(cr, charities);

  const op1 = {
    name: "upgrade-to-v2",
    target: proxy,
    value: 0n,
    data: upgradeData,
    predecessor: ethers.ZeroHash,
    salt: ethers.id(`${SALT_PREFIX}-${chain}-impl`),
  };
  op1.id = opId(op1);

  const op2 = {
    name: "wire-charity-registry",
    target: proxy,
    value: 0n,
    data: setRegistryData,
    predecessor: op1.id,
    salt: ethers.id(`${SALT_PREFIX}-${chain}-registry`),
  };
  op2.id = opId(op2);

  const op3 = {
    name: "migrate-charities",
    target: registry,
    value: 0n,
    data: registerData,
    predecessor: op2.id,
    salt: ethers.id(`${SALT_PREFIX}-${chain}-migrate`),
  };
  op3.id = opId(op3);

  return [op1, op2, op3];
}

// ---------------------------------------------------------------------------
// Config / ops-record IO
// ---------------------------------------------------------------------------

/** Load the per-chain upgrade config from disk. */
function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

/** Per-chain token config with a top-level fallback (legacy configs). */
function chainTokens(cfg, config) {
  return cfg.tokens || config.tokens || [];
}

/** Per-chain charity list with a top-level fallback. */
function chainCharities(cfg, config) {
  return cfg.charities || config.charities || [];
}

/** Absolute path of the ops record JSON for a chain. */
function opsFile(chain) {
  return path.join(ROOT, "deployments", `upgrade-ops-${chain}.json`);
}

/** Load a chain's ops record, or an empty one if none exists yet. */
function loadOps(chain) {
  const file = opsFile(chain);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { chain, ops: {} };
}

/** Persist a chain's ops record (timelock op ids, tx hashes, addresses). */
function saveOps(chain, record) {
  fs.writeFileSync(opsFile(chain), JSON.stringify(record, null, 2));
}

/** All configured chain keys. */
function chainKeys(config) {
  return Object.keys(config.chains);
}

/**
 * Resolve the list of chain keys to operate on from argv (one chain, or all).
 */
function chainArg(config, argv) {
  const explicit = argv[3];
  if (explicit && config.chains[explicit]) return [explicit];
  if (explicit && explicit !== "all") throw new Error(`Unknown chain "${explicit}"`);
  return chainKeys(config);
}

/** Construct an ethers provider for a chain, preferring its env RPC URL. */
function providerFor(cfg) {
  const url = process.env[cfg.rpcEnv] || cfg.defaultRpc;
  if (!url) throw new Error(`No RPC for chain ${cfg.name} (env ${cfg.rpcEnv} or defaultRpc)`);
  return new ethers.JsonRpcProvider(url, cfg.chainId, { staticNetwork: true });
}

/**
 * Mutation gate: refuse to spend gas / mutate live state until the operator has
 * reviewed `validate` and marked the chain verified in the config.
 */
function requireVerified(cfg) {
  if (cfg.verified !== true) {
    throw new Error(
      `${cfg.name}: not marked verified (verified:true) in upgrade-config.json. ` +
        `Run \`node scripts/live-upgrade.cjs validate ${cfg.name}\`, confirm the addresses ` +
        "and that you control the signer key, then set verified:true.",
    );
  }
}

/**
 * Load and strictly check a signer against the expected address + role.
 */
function signerFor(cfg, expectedAddr, what) {
  const pk = process.env[cfg.pkEnv] || process.env.PRIVATE_KEY;
  if (!pk) throw new Error(`No key for ${cfg.name} (env ${cfg.pkEnv} or PRIVATE_KEY)`);
  const wallet = new ethers.Wallet(pk);
  if (!expectedAddr) throw new Error(`${cfg.name}: no ${what} address recorded — refusing to sign`);
  if (wallet.address.toLowerCase() !== expectedAddr.toLowerCase()) {
    throw new Error(
      `${cfg.name}: loaded key derives ${wallet.address}, but the recorded ${what} is ${expectedAddr}. Refusing to sign with any other key.`,
    );
  }
  return wallet;
}

/** Read the EIP-1967 implementation slot (returns checksummed address or null). */
async function readImplSlot(provider, proxy) {
  const raw = await provider.getStorage(proxy, EIP1967_IMPL_SLOT);
  if (!raw || raw === ethers.ZeroHash) return null;
  return ethers.getAddress(`0x${raw.slice(26)}`);
}

/** Emit a pass/fail line and fold the result into the accumulator object. */
function recordCheck(state, label, pass, detail) {
  console.log(`  ${pass ? "[OK]" : "[FAIL]"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!pass) state.ok = false;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Read-only: print each chain's proxy, timelock, roles, impl slot and op state. */
async function cmdStatus(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== ${cfg.name} (${key}, chainId ${cfg.chainId}) ===`);
    if (!cfg.proxy || !cfg.timelock) {
      console.log("  MISSING proxy/timelock addresses — reconcile before use.");
      continue;
    }
    const provider = providerFor(cfg);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, provider);
    try {
      const [owner, impl, minDelay, proposerRole, executorRole] = await Promise.all([
        dd.owner(),
        readImplSlot(provider, cfg.proxy),
        tl.getMinDelay(),
        tl.PROPOSER_ROLE(),
        tl.EXECUTOR_ROLE(),
      ]);
      console.log(`  proxy        ${cfg.proxy}`);
      console.log(`  owner        ${owner}  ${owner.toLowerCase() === cfg.timelock.toLowerCase() ? "[OK == timelock]" : "[WARN != timelock]"}`);
      console.log(`  impl slot    ${impl ?? "NOT A PROXY / unreadable"}`);
      console.log(`  timelock     ${cfg.timelock}  minDelay=${minDelay}  ${BigInt(minDelay) >= MIN_DELAY ? "[OK >= 72h]" : "[WARN < 72h]"}`);
      console.log(`  proposer     ${cfg.proposer ?? "unset"}  ${cfg.proposer ? (await tl.hasRole(proposerRole, cfg.proposer)) ? "[OK has role]" : "[WARN no role]" : ""}`);
      console.log(`  executor     ${cfg.executor ?? "unset"}  ${cfg.executor ? (await tl.hasRole(executorRole, cfg.executor)) ? "[OK has role]" : "[WARN no role]" : ""}`);
      try {
        const reg = await dd.charityRegistry();
        console.log(`  registry     ${reg === ethers.ZeroAddress ? "(not set)" : reg}`);
      } catch {
        console.log("  registry     (function absent → old V1 impl, as expected pre-upgrade)");
      }
      try {
        const tc = await dd.tokenConfigs(ethers.ZeroAddress);
        console.log(`  tokenConfigs(address(0))  enabled=${tc.enabled} perTxCap=${tc.perTxCap} dailyCap=${tc.dailyCap} ${tc.enabled ? "[caps LIVE]" : "[deny-by-default]"}`);
      } catch {
        console.log("  tokenConfigs(address(0))  (function absent → caps not live)");
      }
      const ops = buildOpsForChain(key);
      for (const op of ops) {
        const [pending, ready, done] = await Promise.all([
          tl.isOperationPending(op.id),
          tl.isOperationReady(op.id),
          tl.isOperationDone(op.id),
        ]);
        console.log(`  op:${op.name}  pending=${pending} ready=${ready} done=${done}  ${pending || ready ? `eta=${new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString()}` : ""}`);
      }
    } catch (e) {
      console.log(`  [ERROR] ${e.shortMessage || e.message}`);
    }
  }
}

/** Read-only: assert live state (owner, impl slot, minDelay, roles) and report problems. */
async function cmdValidate(config, keys) {
  let failed = false;
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== validate ${cfg.name} ===`);
    const problems = [];
    if (!cfg.proxy || !cfg.timelock) problems.push("missing proxy/timelock");
    if (!problems.length) {
      const provider = providerFor(cfg);
      const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
      const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, provider);
      try {
        const owner = await dd.owner();
        if (owner.toLowerCase() !== cfg.timelock.toLowerCase()) problems.push(`proxy owner ${owner} != timelock ${cfg.timelock}`);
        const impl = await readImplSlot(provider, cfg.proxy);
        if (!impl) problems.push("no EIP-1967 impl slot — not a UUPS proxy?");
        const minDelay = await tl.getMinDelay();
        if (BigInt(minDelay) < MIN_DELAY) problems.push(`minDelay ${minDelay} < 72h`);
        if (cfg.proposer && !(await tl.hasRole(await tl.PROPOSER_ROLE(), cfg.proposer))) problems.push(`proposer ${cfg.proposer} lacks PROPOSER_ROLE`);
        if (cfg.executor && !(await tl.hasRole(await tl.EXECUTOR_ROLE(), cfg.executor))) problems.push(`executor ${cfg.executor} lacks EXECUTOR_ROLE`);
      } catch (e) {
        problems.push(`live read failed: ${e.shortMessage || e.message}`);
      }
    }
    if (problems.length) {
      failed = true;
      for (const p of problems) console.log(`  [FAIL] ${p}`);
    } else {
      console.log(`  [OK] ${cfg.name} ready for plan`);
    }
  }
  if (failed) process.exitCode = 1;
}

/** Dry-run: print the exact calldata + op ids + predecessor chain without signing. */
function cmdPlan(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== plan ${cfg.name} ===`);
    const rec = loadOps(key);
    const impl = rec.implementation || cfg.implementation;
    const registry = rec.registry || cfg.registry;
    if (!impl) { console.log("  [SKIP] no implementation deployed (run deploy-impl)"); continue; }
    if (!registry) { console.log("  [SKIP] no registry deployed (run deploy-registry)"); continue; }

    const tokens = chainTokens(cfg, config);
    const charities = chainCharities(cfg, config);
    if (!tokens.length) console.log("  [WARN] token config is EMPTY — schedule will refuse");
    if (!charities.length) console.log("  [WARN] charity list is EMPTY — schedule will refuse (supply the vetted set)");

    const configs = tokens.map((t) => ({
      enabled: Boolean(t.enabled),
      perTxCap: BigInt(t.perTxCapWei),
      dailyCap: BigInt(t.dailyCapWei),
      dailyWindowStart: 0n,
      dailyVolume: 0n,
    }));
    const tokenAddrs = tokens.map((t) => t.token);
    const ops = buildOps({ chain: key, proxy: cfg.proxy, registry, impl, tokens: tokenAddrs, configs, charities });
    console.log(`  impl       ${impl}`);
    console.log(`  registry   ${registry}`);
    for (const op of ops) {
      console.log(`  ${op.name}:`);
      console.log(`    target=${op.target}`);
      console.log(`    predecessor=${op.predecessor}`);
      console.log(`    salt=${op.salt}`);
      console.log(`    opId=${op.id}`);
      console.log(`    calldata=${op.data.slice(0, 66)}… (${(op.data.length - 2) / 2} bytes)`);
    }
    if (tokens.length) {
      console.log(`  token config (${tokenAddrs.length}):`);
      for (let i = 0; i < tokenAddrs.length; i++) console.log(`    ${tokenAddrs[i]}  enabled=${tokens[i].enabled} perTx=${configs[i].perTxCap} daily=${configs[i].dailyCap}`);
    }
    if (charities.length) console.log(`  charities (${charities.length}): ${charities.join(", ")}`);
  }
}

/**
 * Resolve the three chained ops using the current config + ops record
 * (used by status/plan/schedule/execute/verify). Returns [] until impl and
 * registry addresses are recorded.
 */
function buildOpsForChain(key, config = loadConfig()) {
  const cfg = config.chains[key];
  const rec = loadOps(key);
  const impl = rec.implementation || cfg.implementation;
  const registry = rec.registry || cfg.registry;
  if (!impl || !registry) return [];
  const tokens = chainTokens(cfg, config);
  const configs = tokens.map((t) => ({
    enabled: Boolean(t.enabled),
    perTxCap: BigInt(t.perTxCapWei),
    dailyCap: BigInt(t.dailyCapWei),
    dailyWindowStart: 0n,
    dailyVolume: 0n,
  }));
  return buildOps({
    chain: key,
    proxy: cfg.proxy,
    registry,
    impl,
    tokens: tokens.map((t) => t.token),
    configs,
    charities: chainCharities(cfg, config),
  });
}

/** Deploy the V2 DurationDonation implementation for a chain and record its address. */
async function cmdDeployImpl(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== deploy-impl ${cfg.name} ===`);
    requireVerified(cfg);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.proposer || cfg.executor, "deployer").connect(provider);
    const bal = await provider.getBalance(signer.address);
    if (bal === 0n) throw new Error(`${cfg.name}: deployer ${signer.address} has zero balance`);
    const rec = loadOps(key);
    if (rec.implementation) { console.log(`  [SKIP] implementation already recorded: ${rec.implementation}`); continue; }
    const factory = new ethers.ContractFactory(
      ARTIFACTS.DurationDonation.abi,
      ARTIFACTS.DurationDonation.bytecode,
      signer,
    );
    const impl = await factory.deploy();
    await impl.waitForDeployment();
    const addr = await impl.getAddress();
    rec.implementation = addr;
    rec.implementationBytecodeHash = ethers.keccak256(ARTIFACTS.DurationDonation.deployedBytecode);
    rec.deployedAt = new Date().toISOString();
    saveOps(key, rec);
    console.log(`  [OK] implementation deployed: ${addr}`);
    console.log(`       bytecode hash: ${rec.implementationBytecodeHash}`);
  }
}

/** Deploy the standalone CharityRegistry (owned by the 72h timelock) and record it. */
async function cmdDeployRegistry(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== deploy-registry ${cfg.name} ===`);
    requireVerified(cfg);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.proposer || cfg.executor, "deployer").connect(provider);
    const rec = loadOps(key);
    if (rec.registry) { console.log(`  [SKIP] registry already recorded: ${rec.registry}`); continue; }
    const factory = new ethers.ContractFactory(
      ARTIFACTS.CharityRegistry.abi,
      ARTIFACTS.CharityRegistry.bytecode,
      signer,
    );
    const reg = await factory.deploy(cfg.timelock); // owner = 72h timelock
    await reg.waitForDeployment();
    const addr = await reg.getAddress();
    const onChainOwner = await reg.owner();
    if (onChainOwner.toLowerCase() !== cfg.timelock.toLowerCase()) {
      throw new Error(`${cfg.name}: registry owner ${onChainOwner} != timelock ${cfg.timelock} — aborting`);
    }
    rec.registry = addr;
    rec.registryDeployedAt = new Date().toISOString();
    saveOps(key, rec);
    console.log(`  [OK] CharityRegistry deployed: ${addr} (owner=${onChainOwner})`);
  }
}

/** Schedule the three chained ops via the timelock (signer = proposer). */
async function cmdSchedule(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== schedule ${cfg.name} ===`);
    requireVerified(cfg);
    const tokens = chainTokens(cfg, config);
    const charities = chainCharities(cfg, config);
    if (!tokens.length) throw new Error(`${cfg.name}: token config is EMPTY — set it in upgrade-config.json first`);
    if (!charities.length) throw new Error(`${cfg.name}: charity list is EMPTY — set the vetted wallet set first`);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.proposer, "proposer").connect(provider);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, signer);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);

    const owner = await dd.owner();
    if (owner.toLowerCase() !== cfg.timelock.toLowerCase()) throw new Error(`${cfg.name}: proxy owner ${owner} != timelock — aborting`);
    const minDelay = await tl.getMinDelay();
    if (BigInt(minDelay) < MIN_DELAY) throw new Error(`${cfg.name}: unexpected minDelay ${minDelay}`);
    const proposerRole = await tl.PROPOSER_ROLE();
    if (!(await tl.hasRole(proposerRole, signer.address))) throw new Error(`${cfg.name}: signer ${signer.address} lacks PROPOSER_ROLE`);

    const ops = buildOpsForChain(key);
    if (!ops.length) throw new Error(`${cfg.name}: run deploy-impl and deploy-registry first`);
    const rec = loadOps(key);
    rec.scheduledAt = new Date().toISOString();
    for (const op of ops) {
      if (await tl.isOperationDone(op.id)) { console.log(`  ${op.name} already done — skip`); continue; }
      if (await tl.isOperationPending(op.id)) {
        const eta = new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString();
        console.log(`  ${op.name} already pending (eta ${eta}) — skip`);
        continue;
      }
      const tx = await tl.schedule(op.target, op.value, op.data, op.predecessor, op.salt, minDelay);
      const rc = await tx.wait();
      const eta = new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString();
      rec.ops[op.name] = { opId: op.id, txHash: rc.hash, eta, blockNumber: rc.blockNumber };
      console.log(`  ${op.name} scheduled  opId=${op.id}  tx=${rc.hash}  eta=${eta}`);
      saveOps(key, rec);
    }
    console.log("  SCHEDULE_COMPLETE");
  }
}

/** Execute ready ops in order (signer = executor), skipping done or cancelled ops. */
async function cmdExecute(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== execute ${cfg.name} ===`);
    requireVerified(cfg);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.executor || cfg.proposer, "executor").connect(provider);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, signer);
    const executorRole = await tl.EXECUTOR_ROLE();
    if (!(await tl.hasRole(executorRole, signer.address))) throw new Error(`${cfg.name}: signer ${signer.address} lacks EXECUTOR_ROLE`);

    const ops = buildOpsForChain(key);
    if (!ops.length) throw new Error(`${cfg.name}: run deploy-impl and deploy-registry first`);
    const rec = loadOps(key);
    for (const op of ops) {
      const known = (await tl.isOperationPending(op.id)) || (await tl.isOperationDone(op.id));
      if (!known) {
        const recorded = rec.ops?.[op.name] || {};
        if (recorded.cancelledTxHash || recorded.cancelledBlock) {
          console.log(`  ${op.name} cancelled on-chain (tx ${recorded.cancelledTxHash || recorded.cancelledBlock}) — skip`);
          continue;
        }
        throw new Error(`${op.name}: op ${op.id} not known to timelock — run schedule first`);
      }
      if (await tl.isOperationDone(op.id)) { console.log(`  ${op.name} already executed — skip`); continue; }
      if (!(await tl.isOperationReady(op.id))) {
        const eta = new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString();
        console.log(`  ${op.name} not ready (eta ${eta}) — later ops are chained; stopping here`);
        return;
      }
      const tx = await tl.execute(op.target, op.value, op.data, op.predecessor, op.salt);
      const rc = await tx.wait();
      rec.ops[op.name] = rec.ops[op.name] || {};
      rec.ops[op.name].executedTxHash = rc.hash;
      rec.ops[op.name].executedBlock = rc.blockNumber;
      console.log(`  ${op.name} executed  tx=${rc.hash}`);
      saveOps(key, rec);
    }
    console.log("  EXECUTE_COMPLETE");
  }
}

/**
 * Read the wired CharityRegistry from the proxy, recording the outcome.
 * Returns the registry address, or null if absent/not yet applied.
 */
async function readRegistry(dd, state) {
  try {
    const reg = await dd.charityRegistry();
    recordCheck(state, "charityRegistry wired", reg !== ethers.ZeroAddress, reg);
    return reg;
  } catch {
    recordCheck(state, "charityRegistry wired", false, "function absent (upgrade not applied?)");
    return null;
  }
}

/**
 * Verify each configured token's on-chain config matches and that unlisted
 * tokens stay denied. Returns whether the native token was enabled.
 */
async function verifyTokenConfigs(dd, tokens, state) {
  let nativeExpectEnabled = false;
  try {
    for (const t of tokens) {
      const onChain = await dd.tokenConfigs(t.token);
      const wantEnabled = Boolean(t.enabled);
      if (t.token.toLowerCase() === ethers.ZeroAddress.toLowerCase()) nativeExpectEnabled = wantEnabled;
      const match =
        onChain.enabled === wantEnabled &&
        (!wantEnabled ||
          (onChain.perTxCap === BigInt(t.perTxCapWei) && onChain.dailyCap === BigInt(t.dailyCapWei)));
      recordCheck(
        state,
        `tokenConfigs(${t.symbol || t.token})`,
        match,
        `enabled=${onChain.enabled}/${wantEnabled} perTx=${onChain.perTxCap}/${t.perTxCapWei} daily=${onChain.dailyCap}/${t.dailyCapWei}`,
      );
    }
    const unconfigured = ethers.Wallet.createRandom().address;
    recordCheck(state, "deny-by-default (unlisted token disabled)", (await dd.tokenConfigs(unconfigured)).enabled === false);
  } catch (e) {
    recordCheck(state, "tokenConfigs readable", false, e.shortMessage || e.message);
  }
  return nativeExpectEnabled;
}

/**
 * Simulate a native donation and confirm the allowlist gate behaves as configured.
 */
async function verifyDonationGate(cfg, dd, provider, reg, charities, nativeExpectEnabled, state) {
  if (!charities.length || !reg || reg === ethers.ZeroAddress) {
    console.log("  [SKIP] donation simulation — no charity list recorded");
    return;
  }
  try {
    const cr = new ethers.Contract(reg, ARTIFACTS.CharityRegistry.abi, provider);
    const info = await cr.getCharityInfo(charities[0]);
    recordCheck(state, "first charity registered+active", info.isRegistered_ && info.isActive_, charities[0]);
    const data = dd.interface.encodeFunctionData("donateNative", [charities[0], 0n]);
    try {
      await provider.call({ from: cfg.proposer || ethers.ZeroAddress, to: cfg.proxy, data, value: DONATION_SIMULATION_WEI });
      recordCheck(
        state,
        "native donation simulation",
        nativeExpectEnabled,
        nativeExpectEnabled ? "succeeded" : "unexpectedly succeeded while native is not allowlisted",
      );
    } catch (e) {
      if (nativeExpectEnabled) recordCheck(state, "native donation simulation", false, e.shortMessage || e.message);
      else recordCheck(state, "native donation blocked by allowlist (expected)", true, e.shortMessage || "reverted");
    }
  } catch (e) {
    recordCheck(state, "donation simulation", false, e.shortMessage || e.message);
  }
}

/** Verify post-upgrade state: impl slot, registry, token configs, deny-by-default. */
async function cmdVerify(config, keys) {
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== verify ${cfg.name} ===`);
    const provider = providerFor(cfg);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const rec = loadOps(key);
    const impl = rec.implementation || cfg.implementation;
    const registry = rec.registry || cfg.registry;
    const state = { ok: true };

    const onChainImpl = await readImplSlot(provider, cfg.proxy);
    recordCheck(state, "impl slot == deployed impl", Boolean(onChainImpl && impl && onChainImpl.toLowerCase() === impl.toLowerCase()), `slot=${onChainImpl} expected=${impl}`);

    const reg = await readRegistry(dd, state);
    if (reg && registry) recordCheck(state, "charityRegistry == deployed registry", reg.toLowerCase() === registry.toLowerCase(), reg);

    const tokens = chainTokens(cfg, config);
    const nativeExpectEnabled = await verifyTokenConfigs(dd, tokens, state);

    const charities = chainCharities(cfg, config);
    await verifyDonationGate(cfg, dd, provider, reg, charities, nativeExpectEnabled, state);

    console.log(state.ok ? "  VERIFY_COMPLETE" : "  VERIFY_FAILED");
    if (!state.ok) process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Platform-fee op (GIV-1061): one standalone timelocked call,
//   updatePlatformFeeRate(targetBps) on the proxy.
// Separate from the 3-op upgrade chain above (already executed); no predecessor.
// Decision of record: orientation-os dec_0mw1jr9sb5ar650jkt4qrgn2m -> fee_50_bps.
// ---------------------------------------------------------------------------

const FEE_OP_NAME = "set-platform-fee";
const MAX_FEE_RATE_BPS = 500n; // mirrors DurationDonation.MAX_FEE_RATE

/** Validate a fee in basis points against the contract cap. */
function assertFeeBps(feeBps) {
  const v = BigInt(feeBps);
  if (v < 0n || v > MAX_FEE_RATE_BPS) throw new Error(`fee ${v} bps outside 0..${MAX_FEE_RATE_BPS}`);
  return v;
}

/** Calldata for DurationDonation.updatePlatformFeeRate(feeBps). */
function buildSetFeeData(iface, feeBps) {
  return iface.encodeFunctionData("updatePlatformFeeRate", [assertFeeBps(feeBps)]);
}

/**
 * Build the single set-platform-fee op for a chain. The salt encodes the target
 * so a later, different fee change can never collide with this op id.
 */
function buildSetFeeOp({ chain, proxy, feeBps }) {
  const dd = new ethers.Interface(ARTIFACTS.DurationDonation.abi);
  const fee = assertFeeBps(feeBps);
  const op = {
    name: FEE_OP_NAME,
    target: proxy,
    value: 0n,
    data: buildSetFeeData(dd, fee),
    predecessor: ethers.ZeroHash,
    salt: ethers.id(`give-protocol-set-platform-fee-${chain}-${fee}bps`),
  };
  op.id = opId(op);
  return op;
}

/** Read the fee section of the config (target + the value expected on-chain before the change). */
function feeConfig(config) {
  const f = config.platformFee;
  if (!f || f.targetBps === undefined || f.expectedCurrentBps === undefined) {
    throw new Error("upgrade-config.json has no platformFee {targetBps, expectedCurrentBps}");
  }
  return { target: assertFeeBps(f.targetBps), expectedCurrent: assertFeeBps(f.expectedCurrentBps) };
}

function feeOpForChain(key, config) {
  const cfg = config.chains[key];
  return buildSetFeeOp({ chain: key, proxy: cfg.proxy, feeBps: feeConfig(config).target });
}

/** Address the env key for this chain derives, or null. Never prints the key. */
function derivedKeyAddress(cfg) {
  const pk = process.env[cfg.pkEnv] || process.env.PRIVATE_KEY;
  if (!pk) return null;
  try { return new ethers.Wallet(pk).address; } catch { return "INVALID_KEY"; }
}

/**
 * Read-only preflight for the fee op: owner==timelock, minDelay==72h, proposer and
 * executor roles, current fee, env key -> required proposer, op status, an eth_call
 * of the setter as the timelock, and a gas estimate for schedule() from the proposer.
 */
async function cmdFeePreflight(config, keys) {
  const fee = feeConfig(config);
  let allOk = true;
  for (const key of keys) {
    const cfg = config.chains[key];
    const state = { ok: true };
    console.log(`\n=== fee-preflight ${cfg.name} ===`);
    const provider = providerFor(cfg);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, provider);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const op = feeOpForChain(key, config);

    const [owner, minDelay, proposerRole, executorRole, current] = await Promise.all([
      dd.owner(), tl.getMinDelay(), tl.PROPOSER_ROLE(), tl.EXECUTOR_ROLE(), dd.platformFeeRate(),
    ]);
    recordCheck(state, "owner() == timelock", owner.toLowerCase() === cfg.timelock.toLowerCase(), owner);
    recordCheck(state, "getMinDelay() == 259200", BigInt(minDelay) === MIN_DELAY, String(minDelay));
    recordCheck(state, "proposer has PROPOSER_ROLE", await tl.hasRole(proposerRole, cfg.proposer), cfg.proposer);
    const executor = cfg.executor || cfg.proposer;
    recordCheck(state, "executor has EXECUTOR_ROLE", await tl.hasRole(executorRole, executor), executor);
    recordCheck(state, "proposer has CANCELLER_ROLE (abort path)", await tl.hasRole(await tl.CANCELLER_ROLE(), cfg.proposer), cfg.proposer);

    const [isOp, done] = await Promise.all([tl.isOperation(op.id), tl.isOperationDone(op.id)]);
    if (done || BigInt(current) === fee.target) {
      recordCheck(state, `platformFeeRate() already == target ${fee.target}`, BigInt(current) === fee.target, `current=${current} opDone=${done}`);
    } else {
      recordCheck(state, `platformFeeRate() == expected current ${fee.expectedCurrent}`, BigInt(current) === fee.expectedCurrent, String(current));
    }

    const derived = derivedKeyAddress(cfg);
    recordCheck(
      state,
      "env key derives the recorded proposer",
      Boolean(derived && derived.toLowerCase() === cfg.proposer.toLowerCase()),
      derived ? `derived=${derived} required=${cfg.proposer}` : `no key in ${cfg.pkEnv} or PRIVATE_KEY (required=${cfg.proposer})`,
    );

    let simOk = true;
    try { await provider.call({ from: cfg.timelock, to: cfg.proxy, data: op.data }); } catch { simOk = false; }
    recordCheck(state, "eth_call updatePlatformFeeRate(target) as timelock succeeds", simOk, "");

    console.log(`  op ${op.name}  id=${op.id}  exists=${isOp}`);
    if (isOp) {
      const ts = await tl.getTimestamp(op.id);
      console.log(`  already scheduled: eta=${ts > 1n ? new Date(Number(ts) * 1000).toISOString() : "done"}`);
    } else {
      const block = await provider.getBlock("latest");
      const eta = new Date((Number(block.timestamp) + Number(minDelay)) * 1000).toISOString();
      let gas = "n/a";
      try {
        const g = await provider.estimateGas({
          from: cfg.proposer, to: cfg.timelock,
          data: tl.interface.encodeFunctionData("schedule", [op.target, op.value, op.data, op.predecessor, op.salt, minDelay]),
        });
        const fd = await provider.getFeeData();
        const price = fd.maxFeePerGas ?? fd.gasPrice ?? 0n;
        gas = `${g} gas (~${ethers.formatEther(g * price)} native at ${ethers.formatUnits(price, "gwei")} gwei max)`;
      } catch (e) { gas = `estimate failed: ${e.shortMessage || e.message}`; }
      console.log(`  if scheduled now: eta≈${eta}  schedule cost: ${gas}`);
    }
    console.log(`  target=${fee.target} bps  current=${current} bps`);
    console.log(state.ok ? "  FEE_PREFLIGHT_OK" : "  FEE_PREFLIGHT_FAILED");
    if (!state.ok) allOk = false;
  }
  if (!allOk) process.exitCode = 1;
}

/** Dry-run: print the fee op calldata and id per chain without signing. */
function cmdFeePlan(config, keys) {
  const fee = feeConfig(config);
  for (const key of keys) {
    const cfg = config.chains[key];
    const op = feeOpForChain(key, config);
    console.log(`\n=== fee-plan ${cfg.name} (timelock ${cfg.timelock}) ===`);
    console.log(`  ${op.name}: updatePlatformFeeRate(${fee.target})`);
    console.log(`    target=${op.target}\n    data=${op.data}\n    predecessor=${op.predecessor}\n    salt=${op.salt}\n    id=${op.id}`);
  }
}

/**
 * Wait for a tx; on failure or timeout, check on-chain whether the op exists before
 * reporting, so a retry never double-schedules (schedule reverts on an existing op anyway).
 */
async function waitOrReconcile(tx, tl, op, label) {
  try {
    return await tx.wait(1, 300_000);
  } catch (e) {
    const exists = await tl.isOperation(op.id).catch(() => null);
    throw new Error(`${label} wait failed (${e.shortMessage || e.message}); tx=${tx.hash}; isOperation(${op.id})=${exists}. Do not retry until reconciled.`);
  }
}

/** Schedule the fee op (signer = recorded proposer only). Skips chains already scheduled/done. */
async function cmdFeeSchedule(config, keys) {
  const fee = feeConfig(config);
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== fee-schedule ${cfg.name} ===`);
    requireVerified(cfg);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.proposer, "proposer").connect(provider);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, signer);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const op = feeOpForChain(key, config);

    if (await tl.isOperation(op.id)) {
      const ts = await tl.getTimestamp(op.id);
      console.log(`  ${op.name} already exists (timestamp ${ts}) — skip`);
      continue;
    }
    const owner = await dd.owner();
    if (owner.toLowerCase() !== cfg.timelock.toLowerCase()) throw new Error(`${cfg.name}: proxy owner ${owner} != timelock`);
    const minDelay = await tl.getMinDelay();
    if (BigInt(minDelay) !== MIN_DELAY) throw new Error(`${cfg.name}: unexpected minDelay ${minDelay}`);
    if (!(await tl.hasRole(await tl.PROPOSER_ROLE(), signer.address))) throw new Error(`${cfg.name}: signer ${signer.address} lacks PROPOSER_ROLE`);
    const current = BigInt(await dd.platformFeeRate());
    if (current !== fee.expectedCurrent) throw new Error(`${cfg.name}: platformFeeRate()=${current}, expected ${fee.expectedCurrent} — refusing`);
    await provider.call({ from: cfg.timelock, to: cfg.proxy, data: op.data }); // reverts -> abort

    const tx = await tl.schedule(op.target, op.value, op.data, op.predecessor, op.salt, minDelay);
    console.log(`  submitted tx=${tx.hash}`);
    const rc = await waitOrReconcile(tx, tl, op, "schedule");
    const eta = new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString();
    const rec = loadOps(key);
    rec.ops[op.name] = { opId: op.id, targetBps: Number(fee.target), fromBps: Number(current), txHash: rc.hash, eta, blockNumber: rc.blockNumber };
    saveOps(key, rec);
    console.log(`  ${op.name} scheduled  opId=${op.id}  tx=${rc.hash}  eta=${eta}`);
  }
  console.log("  FEE_SCHEDULE_COMPLETE");
}

/** Execute the fee op once ready (signer = recorded executor only), then read back the fee. */
async function cmdFeeExecute(config, keys) {
  const fee = feeConfig(config);
  for (const key of keys) {
    const cfg = config.chains[key];
    console.log(`\n=== fee-execute ${cfg.name} ===`);
    requireVerified(cfg);
    const provider = providerFor(cfg);
    const signer = signerFor(cfg, cfg.executor || cfg.proposer, "executor").connect(provider);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, signer);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const op = feeOpForChain(key, config);

    if (await tl.isOperationDone(op.id)) { console.log(`  ${op.name} already executed — skip`); continue; }
    if (!(await tl.isOperation(op.id))) throw new Error(`${cfg.name}: ${op.name} was never scheduled (or was cancelled)`);
    if (!(await tl.isOperationReady(op.id))) {
      const eta = new Date(Number((await tl.getTimestamp(op.id)) * 1000n)).toISOString();
      throw new Error(`${cfg.name}: ${op.name} not ready yet (eta ${eta})`);
    }
    const tx = await tl.execute(op.target, op.value, op.data, op.predecessor, op.salt);
    console.log(`  submitted tx=${tx.hash}`);
    const rc = await waitOrReconcile(tx, tl, op, "execute");
    const after = BigInt(await dd.platformFeeRate());
    const rec = loadOps(key);
    rec.ops[op.name] = { ...(rec.ops[op.name] || {}), executedTxHash: rc.hash, executedBlock: rc.blockNumber, platformFeeRateAfter: Number(after) };
    saveOps(key, rec);
    console.log(`  ${op.name} executed  tx=${rc.hash}  platformFeeRate()=${after}`);
    if (after !== fee.target) { console.log("  FEE_EXECUTE_MISMATCH"); process.exitCode = 1; }
  }
}

/** Read-only: platformFeeRate() == target and the op is done. */
async function cmdFeeVerify(config, keys) {
  const fee = feeConfig(config);
  let allOk = true;
  for (const key of keys) {
    const cfg = config.chains[key];
    const provider = providerFor(cfg);
    const tl = new ethers.Contract(cfg.timelock, ARTIFACTS.TimelockController.abi, provider);
    const dd = new ethers.Contract(cfg.proxy, ARTIFACTS.DurationDonation.abi, provider);
    const op = feeOpForChain(key, config);
    const state = { ok: true };
    console.log(`\n=== fee-verify ${cfg.name} ===`);
    const current = BigInt(await dd.platformFeeRate());
    recordCheck(state, `platformFeeRate() == ${fee.target}`, current === fee.target, String(current));
    recordCheck(state, `${op.name} op done`, await tl.isOperationDone(op.id), op.id);
    console.log(state.ok ? "  FEE_VERIFY_OK" : "  FEE_VERIFY_FAILED");
    if (!state.ok) allOk = false;
  }
  if (!allOk) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/** Dispatch the requested command against the resolved chain keys. */
function main() {
  const argv = process.argv;
  const command = argv[2] || "status";
  const config = loadConfig();
  const keys = chainArg(config, argv);

  switch (command) {
    case "status": return cmdStatus(config, keys);
    case "validate": return cmdValidate(config, keys);
    case "plan": return cmdPlan(config, keys);
    case "deploy-impl": return cmdDeployImpl(config, keys);
    case "deploy-registry": return cmdDeployRegistry(config, keys);
    case "schedule": return cmdSchedule(config, keys);
    case "execute": return cmdExecute(config, keys);
    case "verify": return cmdVerify(config, keys);
    case "fee-preflight": return cmdFeePreflight(config, keys);
    case "fee-plan": return cmdFeePlan(config, keys);
    case "fee-schedule": return cmdFeeSchedule(config, keys);
    case "fee-execute": return cmdFeeExecute(config, keys);
    case "fee-verify": return cmdFeeVerify(config, keys);
    default: throw new Error(`Unknown command: ${command}`);
  }
}

if (require.main === module) {
  Promise.resolve(main()).catch((e) => {
    console.error("FAILED:", e.shortMessage || e.message);
    process.exitCode = 1;
  });
}

module.exports = {
  opId,
  buildInitializeV2Data,
  buildUpgradeData,
  buildSetRegistryData,
  buildRegisterData,
  buildOps,
  loadConfig,
  assertFeeBps,
  buildSetFeeData,
  buildSetFeeOp,
  feeConfig,
};
