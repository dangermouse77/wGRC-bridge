// Phase 7.5.1 reference codec. Chain evidence and signer checks belong to each action.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { PublicKey } = require("@solana/web3.js");
const { TESTNET_GENESIS } = require("./gridcoin-deposit.cjs");

const program = new PublicKey("AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");
const testnet = Buffer.from(TESTNET_GENESIS, "hex");
const devnet = new PublicKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
const sha = bytes => createHash("sha256").update(bytes).digest();
const pda = (seed, ...keys) => PublicKey.findProgramAddressSync([Buffer.from(seed), ...keys], program)[0];
const bridge = pda("bridge");
const mint = pda("mint");
const version = 1;
const chunkBytes = 512;
const maxChunks = 8;
const proposals = ["", "DepositProposal", "WithdrawalProposal", "RecoveryProposal"];
const tags = ["", "deposit_v1", "withdrawal_v1", "recovery_v1"];
const approval = { proposal: 32, validator: 32, signature: 64 };
const upload = { length: "u16", received: "u8", sealed: "bool" };
const layouts = {
  DepositProposal: { payload: 412, proof: 64 },
  WithdrawalProposal: { proposer: 32, payload: 444, createdAt: "i64", ...upload },
  RecoveryProposal: { payload: 309 },
  ProposalApproval: approval,
  RecoveryApproval: approval,
  ReserveInput: { txid: 32, vout: "u32", funding: 32 },
  ReserveSignature: { proposal: 32, validator: 32, commitment: 32, ...upload },
  CoordinationChunk: { parent: 32, index: "u8", data: chunkBytes },
};

function encodeField(type, value) {
  if (typeof type === "number") {
    assert.ok(Buffer.isBuffer(value) && value.length === type, "Wrong field length");
    return value;
  }
  if (type === "bool") {
    assert.equal(typeof value, "boolean");
    return Buffer.from([Number(value)]);
  }
  if (type === "i64") {
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64LE(value);
    return bytes;
  }
  assert.ok(Number.isInteger(value));
  const bytes = Buffer.alloc({ u8: 1, u16: 2, u32: 4 }[type]);
  bytes.writeUIntLE(value, 0, bytes.length);
  return bytes;
}

function chunkCount(length) {
  assert.ok(Number.isInteger(length) && length > 0 && length <= chunkBytes * maxChunks,
    "Upload outside coordination limits");
  return Math.ceil(length / chunkBytes);
}

function encodeAccount(name, record) {
  assert.ok(Object.hasOwn(layouts, name));
  const fields = { version: "u8", payer: 32, ...layouts[name] };
  assert.deepEqual(Object.keys(record).sort(), Object.keys(fields).sort());
  assert.equal(record.version, version);
  if (fields.length) {
    const mask = (1 << chunkCount(record.length)) - 1;
    assert.ok(record.received <= mask && (!record.sealed || record.received === mask));
  }
  if (name === "CoordinationChunk") assert.ok(record.index < maxChunks);
  const discriminator = sha("account:" + name).subarray(0, 8);
  return Buffer.concat([discriminator, ...Object.entries(fields).map(([key, type]) =>
    encodeField(type, record[key]))]);
}

function proposalIdentity(payload, action, setVersion, swap) {
  assert.ok(Number.isInteger(action) && action >= 1 && action <= 3);
  assert.ok(typeof setVersion === "bigint" && setVersion > 0n);
  encodeField(layouts[proposals[action]].payload, payload);
  const prefix = Buffer.concat([Buffer.from("wGRC-swap\x01\x00"), Buffer.from([action]),
    testnet, devnet.toBuffer(), program.toBuffer(), bridge.toBuffer(), mint.toBuffer()]);
  assert.ok(payload.subarray(0, 172).equals(prefix) && payload.readBigUInt64LE(172) === setVersion,
    "Foreign approval context");
  const expected = action === 3 ? new PublicKey(payload.subarray(180, 212))
    : pda("swap", payload.subarray(180, 212));
  assert.ok(expected.equals(swap), "Wrong swap");
  if (action === 2) assert.ok(payload.subarray(246, 278).equals(swap.toBuffer()), "Wrong escrow");
  const digest = sha(payload);
  const proposal = pda(tags[action], digest);
  const context = sha(payload.subarray(0, 180));
  const vote = validator => pda(action === 3 ? "recover_vote_v1" : "vote_v1",
    context, swap.toBuffer(), validator.toBuffer());
  return { digest, proposal, vote };
}

function reserveInput(txid, vout) {
  assert.match(txid, /^[0-9a-f]{64}$/);
  assert.ok(vout < 0xffffffff);
  return pda("input_v1", testnet, Buffer.from(txid, "hex"), encodeField("u32", vout));
}

function reserveSignature(proposal, validator) {
  return pda("signature_v1", proposal.toBuffer(), validator.toBuffer());
}

function chunkAddress(parent, index) {
  assert.ok(index < maxChunks);
  return pda("chunk_v1", parent.toBuffer(), encodeField("u8", index));
}

function assemble(parent, length, commitment, chunks) {
  const count = chunkCount(length);
  assert.equal(chunks.length, count);
  const ordered = Array(count);
  for (const chunk of chunks) {
    encodeAccount("CoordinationChunk", chunk);
    assert.ok(chunk.parent.equals(parent.toBuffer()) && chunk.index < count && !ordered[chunk.index],
      "Foreign or duplicate chunk");
    ordered[chunk.index] = chunk.data;
  }
  const bytes = Buffer.concat(ordered);
  assert.ok(bytes.subarray(length).every(byte => byte === 0), "Nonzero padding");
  const raw = bytes.subarray(0, length);
  assert.ok(sha(raw).equals(commitment), "Wrong transaction commitment");
  return raw;
}

module.exports = { encodeAccount, proposalIdentity, reserveInput, reserveSignature, chunkAddress, assemble };
