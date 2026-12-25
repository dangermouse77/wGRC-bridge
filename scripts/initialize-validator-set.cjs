const assert = require("node:assert/strict");
const { AnchorProvider, Program } = require("@anchor-lang/core");
const { PublicKey, SystemProgram } = require("@solana/web3.js");
const { devnetConnection } = require("./solana-devnet.cjs");
const idl = require("../target/idl/wgrc_bridge.json");

// Testnet pilot attesters, in operator inventory order.
const validators = [
  "2FKpqMwdBNfgjtG44zSX1YmRa4g6qX4X8QQN7pJrtPLj",
  "8Qg9mq6ELuqvBisowZk6XBaU6uequBm6REFcqpBzEgoe",
  "Dtz7DybHkLbePzqcfDdVRKSVpTb7YBEuuGkUuvSBw34w",
].map(key => new PublicKey(key));

async function main() {
  const mode = process.argv[2];
  assert.ok(process.argv.length === 3 && ["--check", "--initialize"].includes(mode),
    "Use --check or --initialize.");
  assert.ok(process.env.ANCHOR_PROVIDER_URL && process.env.ANCHOR_WALLET,
    "Set ANCHOR_PROVIDER_URL and ANCHOR_WALLET for the Devnet bridge admin.");
  const connection = await devnetConnection();
  const provider = new AnchorProvider(connection, AnchorProvider.env().wallet, {
    commitment: "finalized",
    preflightCommitment: "confirmed",
  });
  const program = new Program(idl, provider);
  assert.equal(program.programId.toBase58(), "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");
  const [bridge] = PublicKey.findProgramAddressSync([Buffer.from("bridge")], program.programId);
  const [validatorSet] = PublicKey.findProgramAddressSync(
    [Buffer.from("validator_set"), bridge.toBuffer()], program.programId,
  );
  const settings = await program.account.bridge.fetch(bridge, "finalized");
  const admin = provider.wallet.publicKey;
  let configured = await program.account.validatorSet.fetchNullable(validatorSet, "finalized");
  if (!configured && mode === "--initialize") {
    assert.ok(settings.admin.equals(admin), "Use the current bridge admin wallet.");
    const signature = await program.methods.initializeValidatorSet(validators).accountsStrict({
      admin, bridge, validatorSet, systemProgram: SystemProgram.programId,
    }).rpc();
    console.log("Initialization transaction", signature);
    configured = await program.account.validatorSet.fetch(validatorSet, "finalized");
  }
  assert.ok(configured, "Validator set is not initialized.");
  assert.ok(configured.bridge.equals(bridge));
  assert.equal(configured.version.toString(), "1");
  assert.equal(configured.threshold, 2);
  assert.deepEqual(configured.validators.map(String), validators.map(String));
  console.log("Validator set verified", validatorSet.toBase58());
}

module.exports = { validators };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
