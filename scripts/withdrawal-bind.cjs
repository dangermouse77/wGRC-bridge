const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program,
  ComputeBudgetProgram, Keypair } = require("@solana/web3.js");
const { inspectProposal, readEscrow } = require("./withdrawal-inspect.cjs");
const { addresses, download, read, parts } = require("./withdrawal-public.cjs");
const { proposalIdentity, reserveInput } = require("./coordination.cjs");
const { devnetConnection } = require("./solana-devnet.cjs");

function target(program, message) {
  const swap = new PublicKey(message.subarray(246, 278));
  const { proposal, vote, digest } = proposalIdentity(message, 2, 1n, swap);
  const payer = program.provider.wallet.publicKey;
  const { bridge, validatorSet, funding } = addresses(program, swap, payer);
  return { vote, digest, accounts: { payer, swap, bridge, validatorSet, proposal, funding,
    systemProgram: SystemProgram.programId } };
}

function castVote(program, signer, message, commitment = "finalized") {
  const { accounts, vote, digest } = target(program, message);
  const validator = signer.publicKey;
  const verify = Ed25519Program.createInstructionWithPrivateKey({ privateKey: signer.secretKey, message: digest });
  return program.methods.approveWithdrawalFunding().accountsStrict({ ...accounts, validator,
    vote: vote(validator), instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
    .preInstructions([verify]).signers([signer]).rpc({ commitment, preflightCommitment: "confirmed" });
}

async function currentVotes(program, message, validators, commitment = "finalized") {
  const swap = new PublicKey(message.subarray(246, 278));
  const { proposal, vote } = proposalIdentity(message, 2, 1n, swap);
  const keys = validators.map(v => new PublicKey(v));
  assert.equal(new Set(keys.map(String)).size, 3, "Invalid validator set");
  const records = await read(program, "proposalApproval", keys.map(vote), commitment);
  const matching = [], other = [];
  records.forEach((record, i) => {
    if (!record) return;
    assert.ok(record.version === 1 && record.validator.equals(keys[i]), "Invalid vote");
    (record.proposal.equals(proposal) ? matching : other).push(String(keys[i]));
  });
  return { matching, other };
}

function bindFunding(program, message, length, inputs, validators, commitment = "finalized") {
  const { accounts, vote } = target(program, message);
  const remaining = [
    ...parts(accounts.proposal, length).map(pubkey => ({ pubkey, isSigner: false, isWritable: false })),
    ...inputs.map(({ txid, vout }) => ({ pubkey: reserveInput(txid, vout), isSigner: false, isWritable: true })),
  ];
  assert.ok(validators.length >= 2, "Waiting for two matching approvals");
  const [first, second] = validators.map(v => vote(new PublicKey(v)));
  return program.methods.bindWithdrawalFunding().accountsStrict({ ...accounts, first, second })
    .remainingAccounts(remaining).preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 600000 })])
    .rpc({ commitment, preflightCommitment: "confirmed" });
}

async function main() {
  const [mode, source, address, flag, extra] = process.argv.slice(2);
  const json = path => JSON.parse(fs.readFileSync(path, "utf8"));
  if (mode === "check" && source && !address) {
    const proposal = json(source);
    assert.deepEqual(Object.keys(proposal).sort(), ["swap", "unsignedHex"]);
    const { bound, report } = await inspectProposal(proposal.swap, () => proposal.unsignedHex);
    assert.ok(bound, "Funding authorization missing");
    console.log(JSON.stringify({ swap: report.swap, authorizedDigest: report.digest }));
    return;
  }
  assert.ok(["vote", "status", "bind"].includes(mode) && address && !extra &&
    (!flag || (mode === "vote" && flag === "--replace")),
    "Use vote SWAP PROPOSAL_PDA [--replace] | status SWAP PROPOSAL_PDA | bind SWAP PROPOSAL_PDA | check FILE");
  const { AnchorProvider, Program, Wallet } = require("@anchor-lang/core");
  const connection = await devnetConnection();
  const provider = mode === "status" ? { connection } : new AnchorProvider(connection, Wallet.local(),
    { commitment: "finalized", preflightCommitment: "confirmed" });
  const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
  const swap = new PublicKey(source);
  const fetched = await download(program, swap, new PublicKey(address));
  const { message, proposal } = fetched;
  const state = await readEscrow(connection, swap);
  const digest = proposalIdentity(message, 2, 1n, swap).digest.toString("hex");
  const votes = await currentVotes(program, message, state.validators);
  const report = { swap: source, proposal: address, digest, ...votes, boundDigest: state.boundDigest };
  if (mode === "status") return console.log(JSON.stringify(report));
  if (state.boundDigest) {
    assert.equal(state.boundDigest, digest, "Conflicting funding authorization");
    return console.log(JSON.stringify(report));
  }
  const checked = await inspectProposal(source, () => proposal.unsignedHex);
  assert.ok(checked.message.equals(message), "Published terms differ from local inspection");
  if (mode === "vote") {
    assert.ok(process.env.WGRC_ATTESTER_KEYPAIR, "Set WGRC_ATTESTER_KEYPAIR");
    const signer = Keypair.fromSecretKey(Uint8Array.from(json(process.env.WGRC_ATTESTER_KEYPAIR)));
    const validator = String(signer.publicKey);
    assert.ok(checked.validators.includes(validator), "Unknown validator");
    if (votes.matching.includes(validator)) return console.log(JSON.stringify(report));
    assert.ok(!votes.other.includes(validator) || flag === "--replace", "Review competing vote before --replace");
    const signature = await castVote(program, signer, message);
    const latest = await currentVotes(program, message, checked.validators);
    assert.ok(latest.matching.includes(validator), "Recheck finalized vote");
    console.log(JSON.stringify({ ...report, ...latest, signature }));
  } else {
    const signature = await bindFunding(program, message, proposal.unsignedHex.length / 2,
      checked.inputs, votes.matching);
    const latest = await readEscrow(connection, swap);
    assert.equal(latest.boundDigest, digest, "Recheck finalized funding record");
    console.log(JSON.stringify({ ...report, signature, boundDigest: digest }));
  }
}

module.exports = { castVote, currentVotes, bindFunding };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
