export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
export ANCHOR_WALLET="$HOME/.config/solana/devnet.json"

cd ../..

node <<'NODE'
const { AnchorProvider, BN, Program } = require("@anchor-lang/core");
const { PublicKey, SystemProgram } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
} = require("@solana/spl-token");

async function main() {
     
  const environment = AnchorProvider.env();
  const provider = new AnchorProvider(environment.connection, environment.wallet, {
    commitment: "finalized",
    preflightCommitment: "finalized",
  });  

const program = new Program(require("./target/idl/wgrc_faucet.json"), provider);
  if (program.programId.toBase58() !== "3pFGVpHnoktMm9Fjqb1Dofg7iV5SFnn6VZVZYbZftYFa") {
    throw new Error("The local IDL does not match the deployed faucet.");
  }

  const mint = new PublicKey("4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S");
  const [faucet] = PublicKey.findProgramAddressSync([Buffer.from("faucet")], program.programId);
  const vault = getAssociatedTokenAddressSync(mint, faucet, true);

  if (!(await program.account.faucet.fetchNullable(faucet, "confirmed"))) {
    const signature = await program.methods.initialize(new BN("100000000")).accountsStrict({
      authority: provider.wallet.publicKey,
      program: program.programId,
      programData: new PublicKey("6RTjEZZgHb3XV2dm1832arVztDMh5hBStirJfnswbcmk"),
      faucet,
      mint,
      vault,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }).rpc();
    console.log("Initialize signature:", signature);
  }

  console.log("Vault:", vault.toBase58());
}

main().catch(error => { console.error(error); process.exitCode = 1; });
NODE
