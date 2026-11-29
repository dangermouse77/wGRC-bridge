const assert = require("node:assert/strict");
const { AnchorProvider, BN, Program } = require("@anchor-lang/core");
const { PublicKey } = require("@solana/web3.js");

const DEVNET_URL = "https://api.devnet.solana.com";
const FAUCET_PROGRAM = "3pFGVpHnoktMm9Fjqb1Dofg7iV5SFnn6VZVZYbZftYFa";
const ONE_WGRC = 100_000_000n;
const MAX_U64 = (1n << 64n) - 1n;

async function main() {
  const [maximum, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && /^[1-9]\d{0,11}$/.test(maximum ?? ""),
    "Usage: node scripts/set-faucet-max.cjs MAX_WGRC");
  const amount = BigInt(maximum) * ONE_WGRC;
  assert.ok(amount <= MAX_U64, "Maximum exceeds the token amount limit.");
  assert.equal(process.env.ANCHOR_PROVIDER_URL, DEVNET_URL, "Use the public Solana Devnet RPC.");

  const environment = AnchorProvider.env();
  const provider = new AnchorProvider(environment.connection, environment.wallet, {
    commitment: "finalized",
    preflightCommitment: "finalized",
  });
  const program = new Program(require("../target/idl/wgrc_faucet.json"), provider);
  assert.equal(program.programId.toBase58(), FAUCET_PROGRAM, "IDL does not match the deployed Devnet faucet.");
  const [faucet] = PublicKey.findProgramAddressSync([Buffer.from("faucet")], program.programId);
  const state = await program.account.faucet.fetchNullable(faucet, "finalized");
  assert.ok(state, "Initialize the faucet before setting its maximum.");
  assert.ok(state.authority.equals(provider.wallet.publicKey), "Use the faucet configuration authority wallet.");
  if (state.claimAmount.toString() === amount.toString()) {
    console.log(`Faucet maximum is already ${maximum} wGRC.`);
    return;
  }
  const signature = await program.methods.setClaimAmount(new BN(amount.toString())).accountsStrict({
    authority: provider.wallet.publicKey,
    faucet,
  }).rpc();
  console.log(`Faucet maximum set to ${maximum} wGRC. Signature: ${signature}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
