const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { Keypair, PublicKey, SystemProgram } = require("@solana/web3.js");
const { proposalIdentity, chunkAddress, assemble } = require("./coordination.cjs");
const { inspectProposal, readEscrow } = require("./withdrawal-inspect.cjs");
const { save } = require("./htlc-deposit.cjs");

function addresses(program, swap, proposer) {
  const derive = (name, ...keys) => PublicKey.findProgramAddressSync(
    [Buffer.from(name), ...keys.map(key => key.toBuffer())], program.programId)[0];
  const bridge = derive("bridge");
  return {
    swap, proposer, bridge, validatorSet: derive("validator_set", bridge),
    funding: derive("withdrawal_funding", swap), mint: derive("mint"),
    slot: derive("upload_v1", swap, proposer),
  };
}

function parts(proposal, length) {
  assert.ok(length > 0 && length <= 4096, "Expected 1 to 4096 bytes");
  return Array.from({ length: Math.ceil(length / 512) }, (_, index) => chunkAddress(proposal, index));
}

async function read(program, name, keys, commitment) {
  const accounts = await program.provider.connection.getMultipleAccountsInfo(keys, commitment);
  return accounts.map(info => {
    if (!info || (info.data.length === 0 && info.owner.equals(SystemProgram.programId))) return null;
    assert.ok(info.owner.equals(program.programId), "Foreign account");
    const record = program.coder.accounts.decode(name, info.data);
    assert.equal(info.data.length, program.account[name].size);
    return record;
  });
}

async function download(program, swap, proposal, commitment = "finalized") {
  const [header] = await read(program, "withdrawalProposal", [proposal], commitment);
  assert.ok(header?.version === 1 && header.sealed, "Expected sealed proposal");
  const message = Buffer.from(header.payload);
  const identity = proposalIdentity(message, 2, 1n, swap);
  assert.ok(identity.proposal.equals(proposal), "Wrong proposal address");
  const keys = parts(proposal, header.length);
  assert.equal(header.received, (1 << keys.length) - 1);
  const chunks = await read(program, "coordinationChunk", keys, commitment);
  const raw = assemble(proposal, header.length, message.subarray(412), chunks.map((chunk, index) => {
    assert.ok(chunk && chunk.index === index && chunk.payer.equals(header.payer), "Wrong chunk");
    return { version: chunk.version, index, payer: chunk.payer.toBuffer(),
      parent: chunk.parent.toBuffer(), data: Buffer.from(chunk.data) };
  }));
  return { message, proposer: header.proposer, proposal: { swap: String(swap), unsignedHex: raw.toString("hex") } };
}

// A retry reads the bitmap and sends only missing chunks. Seal rechecks all bytes.
async function publish(program, signer, message, raw, commitment = "finalized") {
  const swap = new PublicKey(message.subarray(246, 278));
  const { proposal, digest } = proposalIdentity(message, 2, 1n, swap);
  const keys = parts(proposal, raw.length);
  const hash = createHash("sha256").update(raw).digest();
  assert.ok(hash.equals(message.subarray(412)), "Wrong transaction commitment");
  const { proposer, bridge, validatorSet, funding, slot, mint } = addresses(program, swap, signer.publicKey);
  const payer = program.provider.wallet.publicKey;
  const systemProgram = SystemProgram.programId;
  const common = { proposer, bridge, validatorSet, swap, funding, proposal };
  // Anchor replaces provider options when rpc receives an options object.
  // Fetch and simulate with a recent confirmed blockhash even when waiting for finality.
  const send = builder => builder.signers([signer]).rpc({ commitment, preflightCommitment: "confirmed" });
  const [existing] = await read(program, "withdrawalProposal", [proposal], commitment);
  if (!existing) {
    await send(program.methods.beginWithdrawalProposal([...digest], [...message.subarray(376, 408)],
      message.readUInt32LE(408), [...hash], raw.length)
      .accountsStrict({ ...common, mint, slot, payer, systemProgram }));
  } else if (!existing.sealed) {
    assert.ok(existing.proposer.equals(proposer) && existing.payer.equals(payer)
      && existing.length === raw.length, "Another upload owns this draft");
  }
  if (!existing?.sealed) {
    for (const [index, chunk] of keys.entries()) {
      if (existing?.received & (1 << index)) continue;
      const data = raw.subarray(index * 512, (index + 1) * 512);
      await send(program.methods.writeWithdrawalChunk(index, data)
        .accountsStrict({ proposer, payer, chunk, proposal, systemProgram }));
    }
    await send(program.methods.sealWithdrawalProposal().accountsStrict(common)
      .remainingAccounts(keys.map(pubkey => ({ pubkey, isSigner: false, isWritable: false }))));
  }
  const fetched = await download(program, swap, proposal, commitment);
  assert.ok(fetched.message.equals(message) && fetched.proposal.unsignedHex === raw.toString("hex"));
  return proposal;
}

async function discard(program, signer, proposal, commitment = "finalized") {
  const [draft] = await read(program, "withdrawalProposal", [proposal], commitment);
  assert.ok(draft?.version === 1 && !draft.sealed, "Expected an unsealed draft");
  const swap = new PublicKey(Buffer.from(draft.payload).subarray(246, 278));
  const { slot } = addresses(program, swap, draft.proposer);
  const common = { proposal, payer: draft.payer, caller: signer.publicKey };
  for (const [index, chunk] of parts(proposal, draft.length).entries()) {
    if (draft.received & (1 << index)) {
      await program.methods.discardWithdrawalChunk().accountsStrict({ ...common, chunk })
        .signers([signer]).rpc({ commitment, preflightCommitment: "confirmed" });
    }
  }
  return program.methods.discardWithdrawalDraft().accountsStrict({ ...common, slot })
    .signers([signer]).rpc({ commitment, preflightCommitment: "confirmed" });
}

async function main() {
  const [mode, source, address, output, ...extra] = process.argv.slice(2);
  assert.ok(source && !extra.length && (["publish", "list", "discard"].includes(mode) && !address ||
    mode === "fetch" && address && output),
  "Use publish FILE | discard PROPOSAL_PDA | list SWAP | fetch SWAP PROPOSAL_PDA OUTPUT");
  const { Program, AnchorProvider, Wallet } = require("@anchor-lang/core");
  const connection = await require("./solana-devnet.cjs").devnetConnection();
  const provider = ["publish", "discard"].includes(mode) ? new AnchorProvider(connection, Wallet.local(),
    { commitment: "finalized", preflightCommitment: "confirmed" }) : { connection };
  const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
  const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
  if (mode === "discard") {
    const signer = Keypair.fromSecretKey(Uint8Array.from(json(process.env.WGRC_ATTESTER_KEYPAIR)));
    console.log(JSON.stringify({ signature: await discard(program, signer, new PublicKey(source)) }));
    return;
  }
  if (mode === "publish") {
    const record = json(source);
    assert.deepEqual(Object.keys(record).sort(), ["swap", "unsignedHex"]);
    const checked = await inspectProposal(record.swap, () => record.unsignedHex);
    assert.ok(!checked.bound, "Funding already authorized");
    // Allow for a full 2-of-3 P2SH script plus CompactSize growth per input.
    const raw = Buffer.from(record.unsignedHex, "hex");
    assert.ok(raw.length + 260 * checked.inputs.length <= 4096, "Signed transaction may exceed 4096 bytes");
    const signer = Keypair.fromSecretKey(Uint8Array.from(json(process.env.WGRC_ATTESTER_KEYPAIR)));
    assert.ok(checked.validators.includes(String(signer.publicKey)), "Unknown validator");
    const proposal = await publish(program, signer, checked.message, raw);
    console.log(JSON.stringify({ ...checked.report, proposal: String(proposal) }));
    return;
  }
  const swap = new PublicKey(source);
  const state = await readEscrow(connection, swap);
  if (mode === "list") {
    const keys = state.validators.map(key => addresses(program, swap, new PublicKey(key)).slot);
    const slots = await read(program, "withdrawalUpload", keys, "finalized");
    console.log(JSON.stringify(slots.flatMap((slot, i) => slot ?
      [{ validator: state.validators[i], proposal: String(slot.proposal) }] : [])));
    return;
  }
  const fetched = await download(program, swap, new PublicKey(address));
  assert.ok(state.validators.includes(String(fetched.proposer)));
  const checked = await inspectProposal(source, () => fetched.proposal.unsignedHex);
  assert.ok(checked.message.equals(fetched.message), "Published terms differ from local inspection");
  save(output, fetched.proposal);
  console.log(JSON.stringify({ ...checked.report, file: output }));
}

module.exports = { read, parts, addresses, publish, download, discard };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
