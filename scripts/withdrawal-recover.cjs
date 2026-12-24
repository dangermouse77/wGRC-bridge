const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { readEscrow, withdrawalPayload, reserve, refundKey } = require("./withdrawal-inspect.cjs");
const { unsignedBytes } = require("./withdrawal-fund.cjs");
const { testnetRpc, baseUnits, resolveGridcoinAddress } = require("./gridcoin-deposit.cjs");
const { reconstructHtlc, save } = require("./htlc-deposit.cjs");
const { approvalInstructions } = require("./deposit-approval.cjs");
const sha = bytes => createHash("sha256").update(bytes).digest();
const id = /^(?!0{64}$)[a-f0-9]{64}$/;

function recoveryPayload(message, funding, spend) {
  assert.ok(message.length === 444 && message[11] === 2);
  assert.match(spend, id);
  if (funding !== null) assert.match(funding, id);
  assert.notEqual(spend, funding);
  const prefix = Buffer.from(message.subarray(0, 180));
  prefix[11] = 3;
  return Buffer.concat([prefix, message.subarray(246, 278), sha(message),
    Buffer.from([funding === null ? 2 : 1]), funding === null ? Buffer.alloc(32) : Buffer.from(funding, "hex"),
    Buffer.from(spend, "hex")]);
}

async function confirmed(rpc, txid) {
  const tx = await rpc("getrawtransaction", txid, true);
  assert.ok(tx.txid === txid && Number.isInteger(tx.confirmations) && tx.confirmations >= 6
    && id.test(tx.blockhash), "Need six Gridcoin confirmations");
  const block = await rpc("getblock", tx.blockhash, true);
  assert.ok(Number.isInteger(block.height) && await rpc("getblockhash", block.height) === tx.blockhash
    && block.tx.some(t => t.txid === txid), "Spend outside active chain");
  return tx;
}

async function checkEvidence(rpc, proposal, contract, reserveScript, amount, index, funding, spend, maxFee) {
  const tx = await confirmed(rpc, spend);
  assert.ok(tx.vout.length && tx.vout.every(o => o.scriptPubKey.hex === reserveScript
    && baseUnits(o.value) > 0n), "Expected reserve-only spend");
  if (funding === null) {
    const original = await rpc("decoderawtransaction", proposal);
    assert.ok(tx.vin.some(i => original.vin.some(j => i.txid === j.txid && i.vout === j.vout)),
      "No conflicting input");
    return;
  }
  const paid = await confirmed(rpc, funding);
  const redeem = (await rpc("validateaddress", reserve)).hex;
  assert.match(redeem, /^52[0-9a-f]+53ae$/);
  const raw = await rpc("getrawtransaction", funding, false);
  assert.equal(unsignedBytes(raw, paid.vin.length, redeem), proposal, "Different funding transaction");
  assert.ok(paid.vout[index]?.scriptPubKey.hex === contract.outputScript
    && baseUnits(paid.vout[index].value) === amount, "Wrong funded HTLC");
  const [input] = tx.vin;
  assert.ok(tx.vin.length === 1 && input.txid === funding && input.vout === index
    && tx.vout.length === 1, "Wrong refund outpoint");
  // Exact stack: one signature, OP_0, OP_PUSHDATA1 and the bound script.
  const script = input.scriptSig.hex;
  const size = parseInt(script.slice(0, 2), 16);
  assert.ok(size >= 9 && size <= 73 && script.slice(2 + 2 * size) ===
    "004c" + (contract.redeemScript.length / 2).toString(16) + contract.redeemScript, "Expected refund branch");
  const fee = amount - baseUnits(tx.vout[0].value);
  assert.ok(fee >= 0n && fee <= maxFee, "Excessive refund fee");
}

function submitRecovery(program, message, ownerTokens, approvals, signer) {
  const { PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY } = require("@solana/web3.js");
  const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");
  const pda = (seed, ...parts) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...parts], program.programId)[0];
  const swap = new PublicKey(message.subarray(180, 212));
  const bridge = pda("bridge");
  const call = program.methods.recoverHtlcWithdrawal(message[244], [...message.subarray(245, 277)],
    [...message.subarray(277)]).accountsStrict({
    owner: signer?.publicKey ?? program.provider.wallet.publicKey, ownerTokens, mint: pda("mint"),
    swap, bridge, validatorSet: pda("validator_set", bridge.toBuffer()),
    funding: pda("withdrawal_funding", swap.toBuffer()), vault: pda("swap_vault", swap.toBuffer()),
    instructions: SYSVAR_INSTRUCTIONS_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
  }).preInstructions(approvals);
  return signer ? call.signers([signer]).rpc() : call.rpc();
}

async function main() {
  const [mode, file, source, spend, ...args] = process.argv.slice(2);
  assert.ok(spend && ({ inspect: 0, attest: 1, recover: 3 })[mode] === args.length,
    "Use inspect|attest|recover PROPOSAL FUNDING_TXID|conflict SPEND_TXID [OUTPUT | OWNER_TOKENS VOTE1 VOTE2]");
  const funding = source === "conflict" ? null : source;
  const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
  const { PublicKey, Keypair } = require("@solana/web3.js");
  const { swap: address, unsignedHex } = read(file);
  const swap = new PublicKey(address);
  const connection = await require("./solana-devnet.cjs").devnetConnection();
  const readState = () => readEscrow(connection, swap, { recovery: true });
  const state = await readState();
  assert.ok(state.binding && await connection.getBlockTime(state.slot) >= state.t1, "Need funding binding and T1");
  assert.match(unsignedHex, /^(?:[a-f0-9]{2})+$/);
  Object.assign(process.env, require("./bridge-rpc-config.cjs").bridgeRpc());
  const { rpc } = await testnetRpc();
  const tip = await rpc("getbestblockhash");
  const contract = await reconstructHtlc(rpc, { ...state, refundKey, t1: state.t2 });
  const index = state.binding.vout;
  const bound = withdrawalPayload(state, swap.toBuffer(), contract.scriptHash,
    { index, commitment: sha(Buffer.from(unsignedHex, "hex")) });
  assert.equal(sha(bound).toString("hex"), state.boundDigest, "Wrong authorized proposal");
  const message = recoveryPayload(bound, funding, spend);
  const { script } = await resolveGridcoinAddress(rpc, reserve);
  const limit = process.env.WGRC_MAX_REFUND_FEE_BASE_UNITS;
  if (funding) assert.match(limit, /^\d{1,19}$/, "Set WGRC_MAX_REFUND_FEE_BASE_UNITS");
  await checkEvidence(rpc, unsignedHex, contract, script, BigInt(state.amountBaseUnits),
    index, funding, spend, funding ? BigInt(limit) : 0n);
  const latest = await readState();
  assert.ok(latest.slot >= state.slot && latest.boundDigest === state.boundDigest
    && tip === await rpc("getbestblockhash"), "Chain view changed. Retry");
  const digest = sha(message).toString("hex");
  console.log({ swap: address, funding, spend, digest });
  if (mode === "attest") {
    const signer = Keypair.fromSecretKey(Uint8Array.from(read(process.env.WGRC_ATTESTER_KEYPAIR)));
    const validator = String(signer.publicKey);
    assert.ok(state.validators.includes(validator), "Unknown validator");
    const signature = require("@noble/curves/ed25519").ed25519.sign(sha(message), signer.secretKey.subarray(0, 32));
    save(args[0], { validator, digest, signature: Buffer.from(signature).toString("base64") });
  } else if (mode === "recover") {
    const { AnchorProvider, Program, Wallet } = require("@anchor-lang/core");
    const provider = new AnchorProvider(connection, Wallet.local(),
      { commitment: "finalized", preflightCommitment: "confirmed" });
    assert.ok(provider.wallet.publicKey.toBuffer().equals(state.owner), "Owner wallet required");
    const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
    const votes = approvalInstructions(message, state.validators, args.slice(1).map(read));
    console.log({ signature: await submitRecovery(program, message, new PublicKey(args[0]), votes) });
    assert.ok((await program.account.withdrawalEscrow.fetch(swap, "finalized")).outcome.refunded);
  }
}

module.exports = { recoveryPayload, submitRecovery, checkEvidence };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
