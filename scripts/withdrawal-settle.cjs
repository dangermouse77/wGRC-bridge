const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { devnetConnection } = require("./solana-devnet.cjs");

function submitSettlement(program, swap, owner, preimage, relay) {
  const { PublicKey } = require("@solana/web3.js");
  const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");
  const pda = (seed, ...parts) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...parts], program.programId)[0];
  const call = program.methods.settleHtlcWithdrawal(preimage).accountsStrict({
    caller: relay?.publicKey ?? program.provider.wallet.publicKey,
    owner, swap, mint: pda("mint"), tokenProgram: TOKEN_PROGRAM_ID,
    funding: pda("withdrawal_funding", swap.toBuffer()),
    vault: pda("swap_vault", swap.toBuffer()),
  });
  return relay ? call.signers([relay]).rpc() : call.rpc();
}

async function main() {
  const [address, extra] = process.argv.slice(2);
  assert.ok(address && !extra && !process.stdin.isTTY,
    "Pipe the published Gridcoin claim preimage as hex to withdrawal-settle.cjs SWAP");
  const { PublicKey } = require("@solana/web3.js");
  const { AnchorProvider, Program, Wallet } = require("@anchor-lang/core");
  const connection = await devnetConnection();
  const provider = new AnchorProvider(connection, Wallet.local(), {
    commitment: "finalized", preflightCommitment: "confirmed",
  });
  const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
  assert.equal(String(program.programId), "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");
  const swap = new PublicKey(address);
  const read = () => program.account.withdrawalEscrow.fetch(swap, "finalized");
  const state = await read();
  if (state.outcome.settled) return console.log({ swap: address, outcome: "settled" });
  assert.ok(state.outcome.pending, "Withdrawal already refunded");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    assert.ok(input.length <= 66, "Expected 64 hex characters");
  }
  assert.match(input.trim(), /^[a-f0-9]{64}$/i);
  const secret = Buffer.from(input.trim(), "hex");
  assert.ok(createHash("sha256").update(secret).digest().equals(Buffer.from(state.terms.secretHash)),
    "Preimage does not match withdrawal");
  const signature = await submitSettlement(program, swap, state.owner, secret);
  console.log({ signature });
  assert.ok((await read()).outcome.settled, "Recheck finalized withdrawal");
  console.log({ swap: address, outcome: "settled" });
}

module.exports = { submitSettlement };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
