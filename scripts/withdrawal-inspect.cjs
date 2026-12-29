const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { baseUnits, testnetRpc, resolveGridcoinAddress } = require("./gridcoin-deposit.cjs");
const { reconstructHtlc } = require("./htlc-deposit.cjs");
const { inspectFunding, checkTimes, approvalPrefix } = require("./deposit-approval.cjs");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { devnetConnection } = require("./solana-devnet.cjs");

const reserve = "2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm";
const refundKey = "03affd5aa2208d830b72eb54f2bbbeeef7e87153ea05e035721f2722bb67bbac29";
const sha = bytes => createHash("sha256").update(bytes).digest();

async function readEscrow(connection, swap, { recovery = false } = {}) {
  const { Program } = require("@anchor-lang/core");
  const { PublicKey } = require("@solana/web3.js");
  const { unpackAccount } = require("@solana/spl-token");
  const program = new Program(require("../target/idl/wgrc_bridge.json"), { connection });
  assert.equal(String(program.programId), "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");
  const pda = (seed, ...parts) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...parts], program.programId)[0];
  const bridge = pda("bridge");
  const mint = pda("mint");
  const vault = pda("swap_vault", swap.toBuffer());
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [bridge, pda("validator_set", bridge.toBuffer()), swap, vault,
      pda("withdrawal_funding", swap.toBuffer())], "finalized");
  function decode(i, name) {
    assert.ok(value[i]?.owner.equals(program.programId), "Missing or foreign finalized " + name);
    return program.coder.accounts.decode(name, value[i].data);
  }
  const config = decode(0, "bridge");
  if (!recovery) assert.equal(config.paused, false, "Bridge paused");
  const set = decode(1, "validatorSet");
  const escrow = decode(2, "withdrawalEscrow");
  const t = escrow.terms;
  assert.ok(escrow.outcome.pending && swap.equals(pda("swap", Buffer.from(t.secretHash))),
    "Expected pending withdrawal PDA");
  assert.ok(set.bridge.equals(bridge) && set.threshold === 2 && set.version.toString() === "1"
    && set.version.eq(escrow.validatorVersion) && new Set(set.validators.map(String)).size === 3,
    "Wrong validator set");
  const token = unpackAccount(vault, value[3]);
  const amount = BigInt(t.amount.toString());
  assert.ok(token.isInitialized && !token.isFrozen && token.owner.equals(swap) && token.mint.equals(mint)
    && token.amount >= amount && amount > 0n, "Invalid withdrawal vault");
  const claim = Buffer.from(t.claimKey);
  const { secp256k1 } = require("@noble/curves/secp256k1");
  assert.ok(claim.toString("hex") !== refundKey && secp256k1.utils.isValidPublicKey(claim));
  const t1 = t.t1.toNumber();
  const t2 = t.t2.toNumber();
  assert.ok(t1 <= 0x7fffffff && t1 - t2 >= 21600 && t2 - escrow.createdAt.toNumber() >= 28800);
  const binding = value[4]?.data.length ? decode(4, "withdrawalFunding") : null;
  if (binding) assert.ok(binding.swap.equals(swap), "Foreign funding record");
  return {
    binding, validators: set.validators.map(String),
    boundDigest: binding && Buffer.from(binding.digest).toString("hex"),
    slot: context.slot, claimKey: claim.toString("hex"), secretHash: Buffer.from(t.secretHash).toString("hex"),
    amountBaseUnits: String(amount), t1, t2, owner: escrow.owner.toBuffer(),
    deployment: { program: program.programId.toBuffer(), bridge: bridge.toBuffer(), mint: mint.toBuffer(),
      genesis: new PublicKey(await connection.getGenesisHash()).toBuffer(), version: BigInt(set.version.toString()) },
  };
}

async function inspectReserve(rpc, { txid, vout }, script, options = {}) {
  const tx = await rpc("getrawtransaction", txid, true);
  const out = tx.vout?.[vout];
  assert.ok(tx.txid === txid && out?.n === vout && out.scriptPubKey.hex === script,
    "Reserve output mismatch");
  const amountBaseUnits = String(baseUnits(out.value));
  assert.ok(BigInt(amountBaseUnits) > 0n, "Empty reserve output");
  const evidence = await inspectFunding(rpc, { txid, vout, amountBaseUnits }, script, options);
  return { ...evidence, amountBaseUnits };
}

async function inspectTransaction(rpc, hex, amount, contract, reserveScript, maxFee) {
  assert.ok(typeof hex === "string" && hex.length <= 200000 && /^(?:[a-f0-9]{2})+$/.test(hex));
  const tx = await rpc("decoderawtransaction", hex);
  assert.ok(tx.locktime === 0 && tx.vin.length > 0 && [1, 2].includes(tx.vout.length));
  const inputs = [];
  const mempool = (await rpc("getrawmempool")).sort();
  const seen = new Set();
  let total = 0n;
  for (const { txid, vout } of tx.vin) {
    assert.ok(/^[a-f0-9]{64}$/.test(txid) && Number.isInteger(vout) && vout >= 0 && vout < 0xffffffff);
    const id = txid + ":" + vout;
    assert.ok(!seen.has(id), "Duplicate reserve input");
    seen.add(id);
    const verified = await inspectReserve(rpc, { txid, vout }, reserveScript);
    total += BigInt(verified.amountBaseUnits);
    inputs.push({ txid, vout });
  }
  let index = -1;
  const outputs = {};
  for (const [i, output] of tx.vout.entries()) {
    const units = baseUnits(output.value);
    assert.ok(output.n === i && units > 0n);
    if (output.scriptPubKey.hex === contract.outputScript) {
      assert.ok(index === -1 && units === amount, "Wrong or duplicate HTLC payment");
      index = i;
      outputs[contract.address] = String(output.value);
    } else {
      assert.equal(output.scriptPubKey.hex, reserveScript, "Change must return to reserve");
      outputs[reserve] = String(output.value);
    }
    total -= units;
  }
  assert.ok(index >= 0 && total > 0n && total <= maxFee, "Missing HTLC or unacceptable network fee");
  // Rebuild with the local node to reject hidden contracts, signatures and trailing data.
  // Gridcoin serializes its transaction timestamp immediately after the version.
  const template = Buffer.from(await rpc("createrawtransaction", inputs, outputs), "hex");
  const raw = Buffer.from(hex, "hex");
  assert.equal(raw.readUInt32LE(4), tx.time);
  template.writeUInt32LE(tx.time, 4);
  assert.ok(template.equals(raw), "Expected canonical unsigned Gridcoin transaction");
  assert.deepEqual((await rpc("getrawmempool")).sort(), mempool, "Mempool changed. Retry inspection.");
  return { index, fee: String(total), commitment: sha(raw), inputs };
}

function withdrawalPayload(state, swap, scriptHash, funding) {
  // Reuse the common 246-byte approval prefix and append the action-2 fields.
  const prefix = approvalPrefix({ ...state, refundKey }, state.deployment, 2);
  const index = Buffer.alloc(4);
  index.writeUInt32LE(funding.index);
  return Buffer.concat([prefix, swap, state.owner, Buffer.from(state.claimKey, "hex"),
    Buffer.from(refundKey, "hex"), Buffer.from(scriptHash, "hex"), index, funding.commitment]);
}

async function inspectProposal(swapAddress, getUnsignedHex) {
  assert.match(process.env.WGRC_MAX_FUNDING_FEE_BASE_UNITS ?? "", /^[1-9]\d{0,19}$/,
    "Set a local WGRC_MAX_FUNDING_FEE_BASE_UNITS");
  const { PublicKey } = require("@solana/web3.js");
  assert.equal(typeof swapAddress, "string");
  const swap = new PublicKey(swapAddress);
  const connection = await devnetConnection();
  Object.assign(process.env, bridgeRpc());
  const { rpc } = await testnetRpc();
  const maxFee = BigInt(process.env.WGRC_MAX_FUNDING_FEE_BASE_UNITS);
  return validateProposal({ swap, rpc, maxFee, read: () => readEscrow(connection, swap),
    blockTime: slot => connection.getBlockTime(slot) }, getUnsignedHex);
}

async function validateProposal({ swap, rpc, maxFee, read, blockTime }, getUnsignedHex) {
  const state = await read();
  const tip = await rpc("getbestblockhash");
  const block = await rpc("getblock", tip, true);
  const tipTime = typeof block.time === "string" ? Date.parse(block.time) / 1000 : block.time;
  checkTimes(state, tipTime, await blockTime(state.slot));
  const contract = await reconstructHtlc(rpc, { ...state, refundKey, t1: state.t2 });
  const { script } = await resolveGridcoinAddress(rpc, reserve);
  const amount = BigInt(state.amountBaseUnits);
  const unsignedHex = await getUnsignedHex({ rpc, amount, contract, reserveScript: script, maxFee });
  const funding = await inspectTransaction(rpc, unsignedHex, amount, contract, script, maxFee);
  const latest = await read();
  assert.ok(latest.slot >= state.slot);
  const message = withdrawalPayload(latest, swap.toBuffer(), contract.scriptHash, funding);
  assert.ok(message.equals(withdrawalPayload(state, swap.toBuffer(), contract.scriptHash, funding)));
  const solTime = await blockTime(latest.slot);
  assert.equal(await rpc("getbestblockhash"), tip, "Gridcoin tip changed. Retry inspection.");
  checkTimes(latest, tipTime, solTime);
  const report = { swap: String(swap), slot: latest.slot, tip, amountBaseUnits: state.amountBaseUnits,
    feeBaseUnits: funding.fee, htlc: contract.address, vout: funding.index, digest: sha(message).toString("hex") };
  assert.ok(!latest.boundDigest || latest.boundDigest === report.digest, "Conflicting funding authorization");
  return { report, message, validators: latest.validators, bound: Boolean(latest.boundDigest), rpc, reserveScript: script,
    inputs: funding.inputs, proposal: { swap: String(swap), unsignedHex } };
}

async function main() {
  const [file, extra] = process.argv.slice(2);
  assert.ok(file && !extra, "Usage: node scripts/withdrawal-inspect.cjs PROPOSAL.json");
  const proposal = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(proposal).sort(), ["swap", "unsignedHex"]);
  const { report } = await inspectProposal(proposal.swap, () => proposal.unsignedHex);
  console.log(JSON.stringify(report));
}

module.exports = { inspectReserve, inspectTransaction, withdrawalPayload, readEscrow, inspectProposal, validateProposal, reserve, refundKey };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
