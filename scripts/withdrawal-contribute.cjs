const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { secp256k1 } = require("@noble/curves/secp256k1");
const { PublicKey, Keypair, SystemProgram } = require("@solana/web3.js");
const { reserveSignature, assemble } = require("./coordination.cjs");
const { addresses, download, read, parts } = require("./withdrawal-public.cjs");
const { unsignedBytes, reserveRedeemScript, sign } = require("./withdrawal-fund.cjs");
const { inspectProposal } = require("./withdrawal-inspect.cjs");
const { save } = require("./htlc-deposit.cjs");
const sha = bytes => createHash("sha256").update(bytes).digest();

// Gridcoin v2 SIGHASH_ALL includes the timestamp and the serialized contracts.
// Each unsigned input has a 36-byte outpoint, empty script and 4-byte sequence.
function signatureHash(raw, index, redeem) {
  const offset = 9 + 41 * index + 36;
  assert.ok(raw.readUInt32LE(0) === 2 && raw[8] <= 13 && index < raw[8] && raw[offset] === 0);
  const script = Buffer.from(redeem, "hex");
  assert.equal(script.length, 105);
  return sha(sha(Buffer.concat([raw.subarray(0, offset), Buffer.from([script.length]), script,
    raw.subarray(offset + 1), Buffer.from([1, 0, 0, 0])])));
}

function verifyPartial(raw, signed, redeem, operator) {
  assert.ok(Number.isInteger(operator) && operator >= 0 && operator < 3);
  assert.ok(signed.length <= 4096 && raw[8] > 0 && raw[8] <= 13);
  const key = Buffer.from(redeem, "hex").subarray(2 + 34 * operator, 35 + 34 * operator);
  const signatures = [];
  assert.equal(unsignedBytes(signed.toString("hex"), raw[8], redeem, signatures),
    raw.toString("hex"), "Changed unsigned transaction");
  assert.equal(signatures.length, raw[8], "Missing input signature");
  signatures.forEach((items, index) => {
    assert.equal(items.length, 1, "Expected one signature per input");
    const der = items[0].subarray(0, -1);
    assert.ok(secp256k1.verify(der, signatureHash(raw, index, redeem), key,
      { lowS: true, format: "der" }), "Invalid reserve signature");
  });
}

async function fetchPartial(program, proposal, validator, commitment = "finalized") {
  const parent = reserveSignature(proposal, validator);
  const [header] = await read(program, "reserveSignature", [parent], commitment);
  if (!header) return null;
  assert.ok(header.version === 1 && header.validator.equals(validator) && header.proposal.equals(proposal));
  if (!header.sealed) return { draft: header };
  const keys = parts(parent, header.length);
  assert.equal(header.received, (1 << keys.length) - 1);
  const chunks = await read(program, "coordinationChunk", keys, commitment);
  return assemble(parent, header.length, Buffer.from(header.commitment), chunks.map((chunk, index) => {
    assert.ok(chunk && chunk.index === index && chunk.payer.equals(header.payer));
    return { version: chunk.version, index, payer: chunk.payer.toBuffer(),
      parent: chunk.parent.toBuffer(), data: Buffer.from(chunk.data) };
  }));
}

async function upload(program, signer, swap, proposal, bytes, commitment = "finalized") {
  const validator = signer.publicKey;
  const contribution = reserveSignature(proposal, validator);
  const { bridge, validatorSet, funding } = addresses(program, swap, validator);
  const common = { bridge, swap, proposal, validator, contribution };
  const payer = program.provider.wallet.publicKey;
  const paid = { ...common, payer, systemProgram: SystemProgram.programId };
  const send = builder => builder.signers([signer]).rpc({ commitment, preflightCommitment: "confirmed" });
  const keys = parts(contribution, bytes.length);
  const existing = await fetchPartial(program, proposal, validator, commitment);
  if (Buffer.isBuffer(existing)) {
    assert.ok(existing.equals(bytes), "Conflicting sealed contribution");
    return contribution;
  }
  const hash = sha(bytes);
  const draft = existing?.draft;
  if (draft) {
    assert.ok(draft.payer.equals(payer) && draft.length === bytes.length &&
      Buffer.from(draft.commitment).equals(hash), "Resume with the original partial and payer");
  } else {
    await send(program.methods.beginReserveSignature([...hash], bytes.length)
      .accountsStrict({ ...paid, validatorSet, funding }));
  }
  for (const [index, chunk] of keys.entries()) {
    if (draft?.received & (1 << index)) continue;
    await send(program.methods.writeReserveChunk(index, bytes.subarray(index * 512, (index + 1) * 512))
      .accountsStrict({ ...paid, chunk }));
  }
  await send(program.methods.sealReserveSignature().accountsStrict(common)
    .remainingAccounts(keys.map(pubkey => ({ pubkey, isWritable: false, isSigner: false }))));
  const saved = await fetchPartial(program, proposal, validator, commitment);
  assert.ok(Buffer.isBuffer(saved) && saved.equals(bytes));
  return contribution;
}

async function collect(program, proposal, validators, raw, redeem, commitment = "finalized") {
  assert.equal(new Set(validators.map(String)).size, 3);
  assert.equal(validators.length, 3);
  const valid = [], rejected = [];
  for (const [index, validator] of validators.entries()) {
    const bytes = await fetchPartial(program, proposal, validator, commitment);
    if (!Buffer.isBuffer(bytes)) continue;
    try {
      verifyPartial(raw, bytes, redeem, index);
      valid.push(String(validator));
    } catch {
      rejected.push(String(validator));
    }
  }
  return { valid, rejected };
}

async function main() {
  const [mode, source, address, file, extra] = process.argv.slice(2);
  assert.ok(address && !extra && ((mode === "publish" && file) || (mode === "verify" && !file)),
    "Use publish SWAP PROPOSAL_PDA LOCAL_CACHE | verify SWAP PROPOSAL_PDA");
  const { Program, Wallet, AnchorProvider } = require("@anchor-lang/core");
  const connection = await require("./solana-devnet.cjs").devnetConnection();
  const provider = mode === "verify" ? { connection } : new AnchorProvider(connection, Wallet.local(),
    { commitment: "finalized", preflightCommitment: "confirmed" });
  const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
  const swap = new PublicKey(source);
  const proposal = new PublicKey(address);
  const fetched = await download(program, swap, proposal);
  const context = await inspectProposal(source, () => fetched.proposal.unsignedHex);
  assert.ok(context.bound && context.message.equals(fetched.message), "Matching finalized binding required");
  const { validators } = require("./initialize-validator-set.cjs");
  assert.deepEqual(context.validators, validators.map(String), "Unexpected pilot operator order");
  const raw = Buffer.from(fetched.proposal.unsignedHex, "hex");
  const redeem = await reserveRedeemScript(context.rpc, context.reserveScript);
  if (mode === "publish") {
    const readJson = path => JSON.parse(fs.readFileSync(path, "utf8"));
    const signer = Keypair.fromSecretKey(Uint8Array.from(readJson(process.env.WGRC_ATTESTER_KEYPAIR)));
    const index = context.validators.indexOf(String(signer.publicKey));
    assert.ok(index >= 0, "Unknown validator");
    const existing = await fetchPartial(program, proposal, signer.publicKey);
    if (Buffer.isBuffer(existing)) {
      verifyPartial(raw, existing, redeem, index);
    } else {
      const cached = fs.existsSync(file);
      assert.ok(cached || !existing, "Restore original signing cache for this draft");
      const record = cached ? readJson(file) : await sign(context);
      assert.equal(record.digest, context.report.digest);
      const bytes = Buffer.from(record.signedHex, "hex");
      assert.equal(record.signedHex, bytes.toString("hex"));
      verifyPartial(raw, bytes, redeem, index);
      if (!cached) save(file, record);
      await upload(program, signer, swap, proposal, bytes);
    }
  }
  const result = await collect(program, proposal, validators, raw, redeem);
  console.log(JSON.stringify({ swap, proposal, digest: context.report.digest, ...result }));
  if (mode === "verify") assert.ok(result.valid.length >= 2, "Waiting for two valid reserve signatures");
}

module.exports = { verifyPartial, fetchPartial, upload, collect };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
