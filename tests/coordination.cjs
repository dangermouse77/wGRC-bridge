const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { PublicKey } = require("@solana/web3.js");
const { payload } = require("../scripts/deposit-approval.cjs");
const { withdrawalPayload, refundKey } = require("../scripts/withdrawal-inspect.cjs");
const { recoveryPayload } = require("../scripts/withdrawal-recover.cjs");
const { encodeAccount, proposalIdentity, reserveInput, reserveSignature, chunkAddress, assemble }
  = require("../scripts/coordination.cjs");

const hash = bytes => createHash("sha256").update(bytes).digest();
const program = new PublicKey("AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");
const derive = (...seeds) => PublicKey.findProgramAddressSync(seeds, program)[0];
const key = Buffer.alloc(32, 1);
const swap = derive(Buffer.from("swap"), key);
const deployment = {
  genesis: new PublicKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").toBuffer(),
  program: program.toBuffer(), bridge: derive(Buffer.from("bridge")).toBuffer(),
  mint: derive(Buffer.from("mint")).toBuffer(), version: 1n, recipient: key,
};
const terms = {
  deployment, owner: key, secretHash: key.toString("hex"), amountBaseUnits: "10000000",
  t1: 64800, t2: 43200, claimKey: "02" + "03".repeat(32), refundKey,
  txid: "04".repeat(32), vout: 1, scriptHash: "05".repeat(32),
};
const deposit = payload(terms, deployment);
const funding = withdrawalPayload(terms, swap.toBuffer(), terms.scriptHash, { index: 0, commitment: key });
const recovery = recoveryPayload(funding, terms.txid, "06".repeat(32));
const common = { version: 1, payer: key };

test("v1 coordination addresses and approval context", () => {
  const identities = [deposit, funding, recovery].map((bytes, i) => {
    const result = proposalIdentity(bytes, i + 1, 1n, swap);
    for (const offset of [0, 9, 11, 12, 44, 76, 108, 140, 172, 180]) {
      const invalid = Buffer.from(bytes);
      invalid[offset] ^= 1;
      assert.throws(() => proposalIdentity(invalid, i + 1, 1n, swap));
    }
    return result;
  });
  const voter = new PublicKey(key);
  assert.equal(new Set(identities.map(id => String(id.vote(voter)))).size, 3);
  const alternative = Buffer.from(funding);
  alternative[443] ^= 1;
  const other = proposalIdentity(alternative, 2, 1n, swap);
  assert.ok(!other.proposal.equals(identities[1].proposal));
  assert.ok(other.vote(voter).equals(identities[1].vote(voter)));
  assert.ok(!other.vote(voter).equals(other.vote(program)));
  assert.ok(!reserveSignature(other.proposal, voter).equals(reserveSignature(other.proposal, program)));
  assert.ok(!reserveInput(terms.txid, 0).equals(reserveInput(terms.txid, 1)));
  assert.equal(String(identities[1].proposal), "99MaNFs7vYAuJ3srHf8bBLbqhKsgD8MTVGBeFAkBWM47");
  assert.equal(String(reserveInput(terms.txid, 1)), "3q3xD5eSfXjRJ8LzLaUhxKiP6QXphDti4xz7zvHVLwjz");
});

test("Anchor discriminator and fixed account allocations", () => {
  const vote = { proposal: key, validator: key, signature: Buffer.alloc(64) };
  const upload = { length: 513, received: 3, sealed: true };
  const cases = [
    ["DepositProposal", { payload: deposit, proof: vote.signature }, 517],
    ["WithdrawalProposal", { proposer: key, payload: funding, createdAt: 1n, ...upload }, 529],
    ["RecoveryProposal", { payload: recovery }, 350],
    ["ProposalApproval", vote, 169], ["RecoveryApproval", vote, 169],
    ["ReserveInput", { txid: key, vout: 1, funding: key }, 109],
    ["ReserveSignature", { proposal: key, validator: key, commitment: key, ...upload }, 141],
    ["CoordinationChunk", { parent: key, index: 0, data: Buffer.alloc(512) }, 586],
  ];
  for (const [name, fields, size] of cases) {
    const record = { ...common, ...fields };
    const bytes = encodeAccount(name, record);
    assert.equal(bytes.length, size);
    assert.deepEqual(bytes.subarray(0, 8), hash("account:" + name).subarray(0, 8));
    assert.throws(() => encodeAccount(name, { ...record, version: 2 }));
    assert.throws(() => encodeAccount(name, { ...record, secret: key }));
  }
});

test("chunk boundaries, canonical order, missing, duplicate and corrupt data", () => {
  for (const length of [1, 512, 513, 4096]) {
    const bytes = Buffer.alloc(length, 7);
    const chunks = Array.from({ length: Math.ceil(length / 512) }, (_, index) => {
      const data = Buffer.alloc(512);
      bytes.copy(data, 0, index * 512);
      return { ...common, parent: key, index, data };
    });
    const parent = new PublicKey(key);
    const check = parts => assemble(parent, length, hash(bytes), parts);
    assert.deepEqual(check(chunks.reverse()), bytes);
    assert.throws(() => check(chunks.slice(1)));
    if (length > 512) assert.throws(() => check(chunks.map(() => chunks[0])));
    assert.throws(() => check([{ ...chunks[0], parent: program.toBuffer() }, ...chunks.slice(1)]));
    chunks[0].data[511] ^= 1;
    assert.throws(() => check(chunks));
  }
  assert.throws(() => chunkAddress(swap, 8));
  assert.throws(() => assemble(swap, 4097, key, []));
});

test("proposal publication uses confirmed blockhashes while awaiting finality", async () => {
  const { publish } = require("../scripts/withdrawal-public.cjs");
  const raw = Buffer.from([1, 2, 3]);
  const message = withdrawalPayload(terms, swap.toBuffer(), terms.scriptHash, { index: 0, commitment: hash(raw) });
  const signer = { publicKey: new PublicKey(key) };
  const stop = new Error("stop before submission");
  const builder = {
    accountsStrict() { return this; },
    signers() { return this; },
    rpc(options) {
      assert.equal(options.preflightCommitment, "confirmed");
      assert.equal(options.commitment, "finalized");
      throw stop;
    },
  };
  const client = {
    programId: program,
    provider: { wallet: signer, connection: { getMultipleAccountsInfo: async () => [null] } },
    methods: { beginWithdrawalProposal: () => builder },
  };
  await assert.rejects(publish(client, signer, message, raw), error => error === stop);
});

test("public reader checks ownership, sealing, exact bytes and the funding digest", async () => {
  const { download } = require("../scripts/withdrawal-public.cjs");
  const raw = Buffer.alloc(513, 7);
  const message = withdrawalPayload(terms, swap.toBuffer(), terms.scriptHash, { index: 0, commitment: hash(raw) });
  const { proposal } = proposalIdentity(message, 2, 1n, swap);
  const payer = new PublicKey(key);
  const header = { version: 1, sealed: true, proposer: payer, payer, received: 3, payload: message, length: raw.length };
  const chunks = [0, 1].map(index => {
    const data = Buffer.alloc(512);
    raw.copy(data, 0, index * 512);
    return { version: 1, parent: proposal, index, data, payer };
  });
  const accounts = new Map([[String(proposal), header],
    ...chunks.map(chunk => [String(chunkAddress(proposal, chunk.index)), chunk])]);
  const reader = {
    programId: program,
    account: { withdrawalProposal: { size: 529 }, coordinationChunk: { size: 586 } },
    coder: { accounts: { decode: (_, data) => data.record } },
    provider: { connection: { getMultipleAccountsInfo: async (keys, level) => {
      assert.equal(level, "finalized");
      return keys.map(address => {
        const record = accounts.get(String(address));
        return record && { owner: program, data: { record, length: record === header ? 529 : 586 } };
      });
    } } },
  };
  const fetch = () => download(reader, swap, proposal);
  assert.deepEqual((await fetch()).proposal, { swap: String(swap), unsignedHex: raw.toString("hex") });
  header.sealed = false;
  await assert.rejects(fetch(), /sealed/);
  header.sealed = true;
  reader.programId = payer;
  await assert.rejects(fetch(), /Foreign/);
  reader.programId = program;
  chunks[0].data[0] ^= 1;
  await assert.rejects(fetch(), /commitment/);
  accounts.delete(String(chunkAddress(proposal, 0)));
  await assert.rejects(fetch(), /Wrong chunk/);
});

test("finalized vote tally follows replacements and rejects stale or foreign slots", async () => {
  const { currentVotes } = require("../scripts/withdrawal-bind.cjs");
  const validators = [1, 2, 3].map(n => new PublicKey(Buffer.alloc(32, n)));
  const { proposal, vote } = proposalIdentity(funding, 2, 1n, swap);
  const records = [{ version: 1, validator: validators[0], proposal },
    { version: 1, validator: validators[1], proposal: swap }, null];
  const reader = {
    programId: program, account: { proposalApproval: { size: 169 } },
    coder: { accounts: { decode: (_, data) => data.record } },
    provider: { connection: { getMultipleAccountsInfo: async (keys, commitment) => {
      assert.deepEqual(keys, validators.map(vote));
      assert.equal(commitment, "finalized");
      return records.map(record => record && { owner: program, data: { record, length: 169 } });
    } } },
  };
  const tally = () => currentVotes(reader, funding, validators);
  assert.deepEqual(await tally(), { matching: [String(validators[0])], other: [String(validators[1])] });
  records[1].proposal = proposal;
  assert.deepEqual((await tally()).matching, validators.slice(0, 2).map(String));
  records[1].version = 2;
  await assert.rejects(tally(), /Invalid vote/);
  records[1] = records[0];
  await assert.rejects(tally(), /Invalid vote/);
});

test("approval signs the digest and binding supplies ordered chunks and writable locks", () => {
  const { castVote, bindFunding } = require("../scripts/withdrawal-bind.cjs");
  const { Keypair } = require("@solana/web3.js");
  const signer = Keypair.generate();
  const { vote, digest, proposal } = proposalIdentity(funding, 2, 1n, swap);
  const builder = {
    accountsStrict(accounts) { this.accounts = accounts; return this; },
    preInstructions([ix]) { this.ix = ix; return this; },
    signers(keys) { assert.deepEqual(keys, [signer]); return this; },
    remainingAccounts(keys) { this.keys = keys; return this; },
    rpc(opts) { assert.deepEqual(opts, { commitment: "finalized", preflightCommitment: "confirmed" }); },
  };
  const client = { programId: program, provider: { wallet: { publicKey: swap } },
    methods: { approveWithdrawalFunding: () => builder, bindWithdrawalFunding: () => builder } };
  castVote(client, signer, funding);
  assert.deepEqual(builder.ix.data.subarray(112), digest);
  assert.ok(builder.accounts.vote.equals(vote(signer.publicKey)));
  const pair = [signer.publicKey, swap];
  const inputs = [terms, { ...terms, vout: 2 }];
  assert.throws(() => bindFunding(client, funding, 513, inputs, pair.slice(1)), /Waiting/);
  bindFunding(client, funding, 513, inputs, pair);
  assert.deepEqual([builder.accounts.first, builder.accounts.second], pair.map(vote));
  assert.deepEqual(builder.keys.map(m => m.pubkey), [chunkAddress(proposal, 0), chunkAddress(proposal, 1),
    reserveInput(terms.txid, 1), reserveInput(terms.txid, 2)]);
  assert.deepEqual(builder.keys.map(m => m.isWritable), [false, false, true, true]);
});
