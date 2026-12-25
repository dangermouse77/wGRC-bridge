const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { testnetRpc, baseUnits, resolveGridcoinAddress } = require("./gridcoin-deposit.cjs");
const { save, reconstructHtlc } = require("./htlc-deposit.cjs");
const { reserve, refundKey, inspectTransaction, readEscrow, withdrawalPayload } = require("./withdrawal-inspect.cjs");
const { reserveRedeemScript, unsignedBytes } = require("./withdrawal-fund.cjs");
const { parseInputs, buildUnsigned } = require("./withdrawal-propose.cjs");
const { inspectFunding, checkTimes } = require("./deposit-approval.cjs");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { devnetConnection } = require("./solana-devnet.cjs");
const sha = bytes => createHash("sha256").update(bytes).digest();
const now = () => Math.floor(Date.now() / 1000);
const programId = "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy";

function validate(record, owner) {
  assert.ok(record.program === programId && record.owner === owner, "Wrong deployment or owner");
  assert.ok(typeof record.secret === "string" && /^[a-f0-9]{64}$/.test(record.secret)
    && sha(Buffer.from(record.secret, "hex")).toString("hex") === record.secretHash, "Invalid recovery secret");
  assert.match(record.amountBaseUnits, /^[1-9]\d{0,19}$/);
  assert.ok(BigInt(record.amountBaseUnits) <= 0xffffffffffffffffn);
  assert.ok(Number.isSafeInteger(record.t2) && record.t2 > 0 && record.t1 === record.t2 + 21600
    && record.t1 <= 0x7fffffff, "Invalid withdrawal deadlines");
  assert.match(record.claimAddress, /^[mn][1-9A-HJ-NP-Za-km-z]{32,33}$/);
  assert.match(record.claimKey, /^0[23][a-f0-9]{64}$/);
  assert.ok(record.claimKey !== refundKey &&
    record.claimKey !== "03a1708f41794bd6efb9d860c3343e42a86571613781985c894b413dff681fe054",
  "Use a fresh claimant key");
}

async function claimant(rpc, address) {
  assert.match(address, /^[mn][1-9A-HJ-NP-Za-km-z]{32,33}$/);
  const key = await rpc("validateaddress", address);
  assert.ok(key.address === address && key.isvalid && key.ismine && key.iscompressed &&
    /^0[23][a-f0-9]{64}$/.test(key.pubkey), "Expected a wallet-owned compressed Testnet claim key");
  const info = await rpc("validateaddress", reserve);
  assert.ok(info.addresses?.length === 3 && !info.addresses.includes(address), "Check reserve membership");
  return key.pubkey;
}

async function prepare(rpc, owner, amount, claimAddress, time = now()) {
  assert.match(amount, /^(0|[1-9]\d*)(\.\d{1,8})?$/);
  const claimKey = await claimant(rpc, claimAddress);
  const { createHtlcSecret } = await import("../clients/htlc-preimage.mjs");
  const { preimage, hash } = await createHtlcSecret();
  const record = { program: programId, owner, amountBaseUnits: String(baseUnits(amount)),
    claimAddress, claimKey, secret: Buffer.from(preimage).toString("hex"),
    secretHash: Buffer.from(hash).toString("hex"), t2: time + 43200, t1: time + 64800 };
  validate(record, owner);
  return record;
}

function firstLeg(r, gridTime, solTime, local = now()) {
  checkTimes(r, gridTime, solTime, local);
  assert.ok(r.t2 - Math.max(gridTime, solTime, local) >= 28800, "Less than eight hours until T2");
}

async function gridView(rpc, r) {
  assert.equal(await claimant(rpc, r.claimAddress), r.claimKey, "Wrong claimant");
  const tip = await rpc("getbestblockhash");
  const block = await rpc("getblock", tip, true);
  assert.equal(block.hash, tip);
  const time = typeof block.time === "string" ? Date.parse(block.time) / 1000 : block.time;
  const contract = await reconstructHtlc(rpc, { ...r, refundKey, t1: r.t2 });
  const { script } = await resolveGridcoinAddress(rpc, reserve);
  const redeem = await reserveRedeemScript(rpc, script);
  return { tip, time, contract, redeem, script };
}

async function dryFunding(rpc, r, view, fee, inputs, maxFee) {
  const amount = BigInt(r.amountBaseUnits);
  const { hex, change } = await buildUnsigned({ rpc, amount, contract: view.contract,
    reserveScript: view.script, maxFee }, inputs, fee);
  const result = await inspectTransaction(rpc, hex, amount, view.contract, view.script, maxFee);
  assert.deepEqual(result.inputs, inputs);
  assert.equal(result.fee, String(fee));
  assert.equal(await rpc("getbestblockhash"), view.tip, "Gridcoin tip changed. Retry");
  return { inputs, feeBaseUnits: result.fee, changeBaseUnits: String(change), htlc: view.contract.address };
}

async function simulateLock(program, a, r, validators) {
  const sol = await solView(program, a, r, validators);
  try { await a.lock().simulate(); }
  catch (error) {
    const code = error.error?.errorCode?.code;
    const reason = code === "InstructionFallbackNotFound" ? "deployed program lacks lockHtlcWithdrawal" :
      (code || "check deployed program version, IDL, balances and RPC");
    throw new Error("Solana lock simulation failed: " + reason);
  }
  return { ...sol, simulation: "passed" };
}

function client(program, r) {
  const { PublicKey, SystemProgram } = require("@solana/web3.js");
  const { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = require("@solana/spl-token");
  const { BN } = require("@anchor-lang/core");
  const owner = program.provider.wallet.publicKey;
  validate(r, String(owner));
  const pda = (name, ...parts) => PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], program.programId)[0];
  const bridge = pda("bridge");
  const validatorSet = pda("validator_set", bridge.toBuffer());
  const mint = pda("mint");
  const swap = pda("swap", Buffer.from(r.secretHash, "hex"));
  const funding = pda("withdrawal_funding", swap.toBuffer());
  const vault = pda("swap_vault", swap.toBuffer());
  const accounts = { owner, ownerTokens: getAssociatedTokenAddressSync(mint, owner),
    mint, swap, vault, tokenProgram: TOKEN_PROGRAM_ID };
  const lock = () => program.methods.lockHtlcWithdrawal({
    amount: new BN(r.amountBaseUnits), secretHash: [...Buffer.from(r.secretHash, "hex")],
    claimKey: [...Buffer.from(r.claimKey, "hex")], t1: new BN(r.t1), t2: new BN(r.t2),
  }).accountsStrict({ ...accounts, bridge, validatorSet, systemProgram: SystemProgram.programId });
  const refund = () => program.methods.refundHtlcWithdrawal().accountsStrict({ ...accounts, funding });
  return { ...accounts, bridge, validatorSet, funding, lock, refund };
}

async function solView(program, a, r, validators = require("./initialize-validator-set.cjs").validators) {
  const { unpackAccount, unpackMint } = require("@solana/spl-token");
  const connection = program.provider.connection;
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [a.bridge, a.validatorSet, a.mint, a.ownerTokens, a.swap, a.vault, a.funding, a.owner], "finalized");
  assert.ok(value[0]?.owner.equals(program.programId) && value[1]?.owner.equals(program.programId), "Missing bridge or set");
  assert.equal(program.coder.accounts.decode("bridge", value[0].data).paused, false, "Bridge paused");
  const set = program.coder.accounts.decode("validatorSet", value[1].data);
  assert.ok(set.bridge.equals(a.bridge) && set.threshold === 2 && set.version.toString() === "1");
  assert.deepEqual(set.validators.map(String), validators.map(String), "Wrong pilot validators");
  const mint = unpackMint(a.mint, value[2]);
  const tokens = unpackAccount(a.ownerTokens, value[3]);
  assert.ok(mint.isInitialized && mint.decimals === 8 && mint.mintAuthority?.equals(a.mint), "Wrong mint");
  assert.ok(tokens.isInitialized && !tokens.isFrozen && tokens.owner.equals(a.owner) && tokens.mint.equals(a.mint)
    && tokens.amount >= BigInt(r.amountBaseUnits), "Insufficient or invalid owner token account");
  assert.ok(!value[4] && !value[5] && !value[6], "Swap already used. Run status");
  const rent = await connection.getMinimumBalanceForRentExemption(program.account.withdrawalEscrow.size)
    + await connection.getMinimumBalanceForRentExemption(165);
  assert.ok(value[7]?.lamports >= rent + 5000, "Insufficient SOL for rent and fee");
  return { slot: context.slot, time: await connection.getBlockTime(context.slot),
    balanceBaseUnits: String(tokens.amount), lamports: value[7].lamports };
}

async function pending(connection, a, r) {
  const state = await readEscrow(connection, a.swap, { recovery: true });
  assert.ok(state.owner.equals(a.owner.toBuffer()) && ["secretHash", "claimKey", "amountBaseUnits", "t1", "t2"]
    .every(k => state[k] === r[k]), "Recovery file differs from finalized escrow");
  return state;
}

async function verifyClaim(connection, rpc, a, r, txid, read = pending, grid = gridView) {
  assert.match(txid, /^[a-f0-9]{64}$/);
  const state = await read(connection, a, r);
  assert.ok(state.binding, "Funding is not authorized");
  const view = await grid(rpc, r);
  const index = state.binding.vout;
  const tx = await rpc("getrawtransaction", txid, true);
  const raw = await rpc("getrawtransaction", txid, false);
  const commitment = sha(Buffer.from(unsignedBytes(raw, tx.vin.length, view.redeem), "hex"));
  const message = withdrawalPayload(state, a.swap.toBuffer(), view.contract.scriptHash, { index, commitment });
  assert.equal(sha(message).toString("hex"), state.boundDigest, "Different funding transaction");
  const evidence = await inspectFunding(rpc, { txid, vout: index, amountBaseUnits: r.amountBaseUnits }, view.contract.outputScript);
  const latest = await read(connection, a, r);
  assert.equal(latest.boundDigest, state.boundDigest);
  checkTimes(r, view.time, await connection.getBlockTime(latest.slot));
  assert.equal(await rpc("getbestblockhash"), view.tip, "Gridcoin tip changed. Retry");
  return { ...evidence, index, contract: view.contract };
}

async function main() {
  const [mode, file, ...args] = process.argv.slice(2);
  assert.ok(file && (["preflight", "lock"].includes(mode) ? args.length >= 2 :
    ({ prepare: 2, simulate: 0, status: 0, refund: 0, "verify-claim": 1, claim: 2 })[mode] === args.length),
  "Use prepare FILE AMOUNT CLAIM_ADDRESS | preflight|lock FILE FEE_BASE_UNITS TXID:VOUT ... | simulate|status|refund FILE | verify-claim FILE TXID | claim FILE TXID DESTINATION");
  assert.ok(!process.env.WGRC_SURFPOOL_TIME_TRAVEL && process.env.ANCHOR_WALLET && process.env.ANCHOR_PROVIDER_URL,
    "Set Devnet URL and owner wallet, unset WGRC_SURFPOOL_TIME_TRAVEL");
  const { Program, AnchorProvider, Wallet } = require("@anchor-lang/core");
  const connection = await devnetConnection();
  const provider = new AnchorProvider(connection, Wallet.local(), { commitment: "finalized", preflightCommitment: "confirmed" });
  const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
  assert.equal(String(program.programId), programId);
  const owner = String(provider.wallet.publicKey);
  let rpc, endpoint;
  if (!["simulate", "status", "refund"].includes(mode)) {
    if (!process.env.GRC_RPC_URL) Object.assign(process.env, bridgeRpc());
    ({ rpc, endpoint } = await testnetRpc());
  }
  if (mode === "prepare") save(file, await prepare(rpc, owner, ...args));
  assert.ok((fs.statSync(file).mode & 0o077) === 0, "Use chmod 600 on recovery file");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  const a = client(program, r);
  const report = { mode, owner, swap: String(a.swap), vault: String(a.vault), ownerTokens: String(a.ownerTokens),
    amountBaseUnits: r.amountBaseUnits, claimAddress: r.claimAddress, secretHash: r.secretHash, t1: r.t1, t2: r.t2 };
  if (mode === "status" || mode === "refund") {
    const read = () => program.account.withdrawalEscrow.fetchNullable(a.swap, "finalized");
    let escrow = await read();
    if (escrow?.outcome.pending) {
      const state = await pending(connection, a, r);
      report.boundDigest = state.boundDigest;
      if (mode === "refund") {
        assert.ok(!state.binding && await connection.getBlockTime(state.slot) >= r.t1, "Need T1 and no funding authorization");
        report.signature = await a.refund().rpc();
        escrow = await read();
        assert.ok(escrow?.outcome.refunded);
      }
    } else assert.ok(mode === "status", "No pending withdrawal");
    report.outcome = escrow ? Object.keys(escrow.outcome)[0] : "absent";
  } else if (mode === "simulate") {
    Object.assign(report, await simulateLock(program, a, r), { gridcoin: "unchecked" });
  } else if (mode === "preflight" || mode === "lock") {
    assert.match(args[0], /^[1-9]\d{0,19}$/);
    assert.match(process.env.WGRC_MAX_FUNDING_FEE_BASE_UNITS ?? "", /^[1-9]\d{0,19}$/, "Set WGRC_MAX_FUNDING_FEE_BASE_UNITS");
    const view = await gridView(rpc, r);
    Object.assign(report, await dryFunding(rpc, r, view, BigInt(args[0]), parseInputs(args.slice(1)),
      BigInt(process.env.WGRC_MAX_FUNDING_FEE_BASE_UNITS)));
    const sol = await simulateLock(program, a, r);
    firstLeg(r, view.time, sol.time);
    assert.equal(await rpc("getbestblockhash"), view.tip, "Gridcoin tip changed. Retry");
    Object.assign(report, sol, { tip: view.tip, reserve, gridcoin: "passed" });
    if (mode === "lock") {
      console.log(JSON.stringify({ swap: report.swap, action: "submitting lock; check status before any retry" }));
      report.signature = await a.lock().rpc();
      await pending(connection, a, r);
      report.outcome = "pending";
    }
  } else if (mode === "verify-claim" || mode === "claim") {
    const { index, confirmations, contract } = await verifyClaim(connection, rpc, a, r, args[0]);
    Object.assign(report, { index, confirmations, address: contract.address });
    if (mode === "claim") {
      assert.ok(["127.0.0.1", "[::1]"].includes(endpoint.hostname), "Use a local Gridcoin wallet or SSH tunnel for claim");
      const dest = await rpc("validateaddress", args[1]);
      assert.ok(dest.isvalid && dest.ismine && dest.iscompressed && dest.address === args[1] && !dest.isscript);
      assert.equal(await rpc("addredeemscript", contract.redeemScript), contract.address);
      try {
        const result = await rpc("claimhtlc", args[0], index, r.secret, args[1]);
        assert.match(result.txid, /^[a-f0-9]{64}$/);
        report.claimTxid = result.txid;
      } catch { throw new Error("Claim outcome uncertain. Inspect the spend before retrying."); }
    }
  }
  console.log(JSON.stringify(report));
}

module.exports = { prepare, validate, firstLeg, dryFunding, client, verifyClaim, simulateLock };
if (require.main === module) main().catch(error => {
  console.error(error instanceof SyntaxError ? "Invalid JSON or recovery file" : error.message);
  process.exitCode = 1;
});
