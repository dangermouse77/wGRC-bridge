const assert = require("node:assert/strict");
const fs = require("node:fs");
const { inspectProposal } = require("./withdrawal-inspect.cjs");
const { approvalInstructions } = require("./deposit-approval.cjs");
const { save } = require("./htlc-deposit.cjs");
const { devnetConnection } = require("./solana-devnet.cjs");

function bindFunding(program, message, instructions) {
  const { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY } = require("@solana/web3.js");
  assert.ok(message.length === 444 && message[11] === 2);
  const pda = (seed, ...parts) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...parts], program.programId)[0];
  const bridge = pda("bridge");
  const swap = new PublicKey(message.subarray(246, 278));
  return program.methods.bindWithdrawalFunding([...message.subarray(376, 408)],
    message.readUInt32LE(408), [...message.subarray(412)]).accountsStrict({
      payer: program.provider.wallet.publicKey, bridge, mint: pda("mint"), swap,
      validatorSet: pda("validator_set", bridge.toBuffer()),
      funding: pda("withdrawal_funding", swap.toBuffer()),
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY, systemProgram: SystemProgram.programId,
    }).preInstructions(instructions).rpc();
}

async function main() {
  const [mode, file, ...args] = process.argv.slice(2);
  assert.ok(file && ({ attest: 1, bind: 2, check: 0 })[mode] === args.length,
    "Use attest PROPOSAL OUTPUT | bind PROPOSAL APPROVAL1 APPROVAL2 | check PROPOSAL");
  const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
  const proposal = read(file);
  assert.deepEqual(Object.keys(proposal).sort(), ["swap", "unsignedHex"]);
  const inspect = () => inspectProposal(proposal.swap, () => proposal.unsignedHex);
  const { report, bound, message, validators } = await inspect();
  if (mode === "attest") {
    assert.ok(!bound, "Funding already authorized");
    const { Keypair } = require("@solana/web3.js");
    const { ed25519 } = require("@noble/curves/ed25519");
    assert.ok(process.env.WGRC_ATTESTER_KEYPAIR, "Set WGRC_ATTESTER_KEYPAIR");
    const signer = Keypair.fromSecretKey(Uint8Array.from(read(process.env.WGRC_ATTESTER_KEYPAIR)));
    const validator = String(signer.publicKey);
    assert.ok(validators.includes(validator), "Unknown validator");
    const signature = ed25519.sign(Buffer.from(report.digest, "hex"), signer.secretKey.subarray(0, 32));
    save(args[0], { validator, digest: report.digest, signature: Buffer.from(signature).toString("base64") });
    console.log({ validator, digest: report.digest });
    return;
  }
  if (!bound && mode === "bind") {
    const { AnchorProvider, Program, Wallet } = require("@anchor-lang/core");
    const provider = new AnchorProvider(await devnetConnection(), Wallet.local(),
      { commitment: "finalized", preflightCommitment: "confirmed" });
    const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
    const instructions = approvalInstructions(message, validators, args.map(read));
    const signature = await bindFunding(program, message, instructions);
    console.log({ signature });
    const latest = await inspect();
    assert.ok(latest.bound && latest.report.digest === report.digest, "Recheck finalized funding record");
  } else {
    assert.ok(bound, "Funding authorization missing");
  }
  console.log({ swap: report.swap, authorizedDigest: report.digest });
}

module.exports = { bindFunding };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
