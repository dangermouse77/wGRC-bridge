#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  printf 'Usage: %s SOLANA_ADDRESS (claim wGRC with the wallet for this address)\n' "${0##*/}" >&2
  exit 1
fi

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd -- "$repo_root"

export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
export ANCHOR_WALLET="${ANCHOR_WALLET:-$HOME/.config/solana/devnet.json}"

node - "$1" <<'NODE'
const { AnchorProvider, Program } = require("@anchor-lang/core");
const { PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
} = require("@solana/spl-token");
const { setTimeout: delay } = require("node:timers/promises");

async function main() {
  const claimant = new PublicKey(process.argv[2]);
  const environment = AnchorProvider.env();
  const provider = new AnchorProvider(environment.connection, environment.wallet, {
    commitment: "finalized",
    preflightCommitment: "finalized",
  });
  if (!provider.wallet.publicKey.equals(claimant)) {
    throw new Error("Set ANCHOR_WALLET to the keypair for SOLANA_ADDRESS. The claimant must sign.");
  }
  const program = new Program(require("./target/idl/wgrc_faucet.json"), provider);
  if (program.programId.toBase58() !== "3pFGVpHnoktMm9Fjqb1Dofg7iV5SFnn6VZVZYbZftYFa") {
    throw new Error("The local IDL does not match the Devnet faucet. Build the updated faucet first.");
  }
  const mint = new PublicKey("4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S");
  const [faucet] = PublicKey.findProgramAddressSync([Buffer.from("faucet")], program.programId);
  const [claimRecord] = PublicKey.findProgramAddressSync(
    [Buffer.from("claim"), claimant.toBuffer()], program.programId,
  );
  const vault = getAssociatedTokenAddressSync(mint, faucet, true);
  const recipientTokens = getAssociatedTokenAddressSync(mint, claimant);
  const signature = await program.methods.claim().accountsStrict({
    claimant,
    faucet,
    mint,
    vault,
    recipientTokens,
    claimRecord,
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
    recentSlotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
  }).rpc();
  console.log(`Claim signature: ${signature}`);

  // Read this transaction's balance delta so other wallet activity cannot
  // change the reported reward. A newly created ATA has no pre-balance.
  let transaction;
  for (let attempt = 0; attempt < 5; attempt++) {
    transaction = await provider.connection.getTransaction(signature, { commitment: "finalized" });
    if (transaction) break;
    if (attempt < 4) await delay(1000);
  }
  const meta = transaction?.meta;
  const accountIndex = transaction?.transaction.message.accountKeys.findIndex(
    (key) => key.equals(recipientTokens),
  );
  const match = (balance) => balance.accountIndex === accountIndex && balance.mint === mint.toBase58();
  const before = meta?.preTokenBalances?.find(match);
  const after = meta?.postTokenBalances?.find(match);
  if (!meta || meta.err || !meta.preTokenBalances || !after) {
    throw new Error("Could not read the claimed amount. Check the signature above on Devnet before retrying.");
  }
  const amount = BigInt(after.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0");
  const oneWGRC = 100_000_000n;
  if (amount <= 0n || amount % oneWGRC !== 0n) {
    throw new Error("Unexpected claim balance change. Check the signature above on Devnet.");
  }
  console.log(`Claimed ${amount / oneWGRC} wGRC.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
NODE
