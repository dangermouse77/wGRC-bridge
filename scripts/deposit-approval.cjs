const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { TESTNET_GENESIS, baseUnits, testnetRpc } = require("./gridcoin-deposit.cjs");
const { reconstruct, save } = require("./htlc-deposit.cjs");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { devnetConnection } = require("./solana-devnet.cjs");

const sha = bytes => crypto.createHash("sha256").update(bytes).digest();
const genesis = Buffer.from(TESTNET_GENESIS, "hex");
const programId = "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy";
const fields = ["recipient", "secretHash", "amountBaseUnits", "t1", "t2", "txid",
  "vout", "claimKey", "refundKey", "scriptHash", "address"];

function approvalPrefix(p, deployment, action) {
  assert.ok(typeof p.secretHash === "string" && /^[a-f0-9]{64}$/.test(p.secretHash)
    && !/^0+$/.test(p.secretHash), "secretHash");
  for (const key of ["claimKey", "refundKey"]) {
    assert.ok(typeof p[key] === "string" && /^0[23][a-f0-9]{64}$/.test(p[key]), key);
  }
  assert.ok(typeof p.amountBaseUnits === "string" && /^[1-9]\d{0,19}$/.test(p.amountBaseUnits));
  assert.ok(Number.isInteger(p.t1) && p.t1 <= 0x7fffffff && Number.isInteger(p.t2)
    && p.t2 > 0 && p.t1 - p.t2 >= 21600, "Invalid HTLC deadlines");
  const bytes = Buffer.alloc(246);
  bytes.write("wGRC-swap");
  bytes.writeUInt16LE(1, 9);
  bytes[11] = action;
  genesis.copy(bytes, 12);
  for (const [offset, value] of [[44, deployment.genesis], [76, deployment.program],
    [108, deployment.bridge], [140, deployment.mint]]) {
    assert.equal(value.length, 32);
    value.copy(bytes, offset);
  }
  bytes.writeBigUInt64LE(deployment.version, 172);
  bytes.write(p.secretHash, 180, "hex");
  bytes.writeBigUInt64LE(BigInt(p.amountBaseUnits), 212);
  bytes.writeBigUInt64LE(BigInt(p.amountBaseUnits), 220);
  bytes.writeBigInt64LE(BigInt(p.t1), 230);
  bytes.writeBigInt64LE(BigInt(p.t2), 238);
  return bytes;
}

function payload(p, deployment) {
  for (const key of ["txid", "scriptHash"]) {
    assert.ok(typeof p[key] === "string" && /^[a-f0-9]{64}$/.test(p[key]) && !/^0+$/.test(p[key]), key);
  }
  assert.ok(Number.isInteger(p.vout) && p.vout >= 0 && p.vout <= 0xffffffff);
  const bytes = Buffer.alloc(412);
  approvalPrefix(p, deployment, 1).copy(bytes);
  assert.equal(deployment.recipient.length, 32);
  deployment.recipient.copy(bytes, 246);
  bytes.write(p.claimKey, 278, "hex");
  bytes.write(p.refundKey, 311, "hex");
  bytes.write(p.txid, 344, "hex");
  bytes.writeUInt32LE(p.vout, 376);
  bytes.write(p.scriptHash, 380, "hex");
  return bytes;
}

function checkTimes(p, grcTime, solTime, local = Math.floor(Date.now() / 1000)) {
  assert.ok(Number.isSafeInteger(grcTime) && Math.abs(local - grcTime) <= 1800, "Stale Gridcoin tip");
  assert.ok(Number.isSafeInteger(solTime) && Math.abs(local - solTime) <= 120, "Stale Solana slot");
  const now = Math.max(grcTime, solTime, local);
  assert.ok(p.t1 - now >= 36000 && p.t2 - now >= 14400, "Insufficient remaining swap time");
}

async function inspectFunding(rpc, p, script, reserveScan) {
  const tx = await rpc("getrawtransaction", p.txid, true);
  assert.ok(tx.txid === p.txid && Number.isInteger(tx.confirmations) && tx.confirmations >= 6
    && /^[a-f0-9]{64}$/.test(tx.blockhash), "Funding needs six active-chain confirmations");
  const block = await rpc("getblock", tx.blockhash, true);
  assert.ok(Number.isInteger(block.height) && await rpc("getblockhash", block.height) === tx.blockhash,
    "Funding block is outside the active chain");
  const out = tx.vout[p.vout];
  assert.ok(out?.n === p.vout && out.scriptPubKey.hex === script
    && baseUnits(out.value) === BigInt(p.amountBaseUnits), "Funding output mismatch");
  const tip = await rpc("getbestblockhash");
  const height = await rpc("getblockcount");
  assert.ok(Number.isSafeInteger(height) && height - block.height >= 5
    && (reserveScan || height - block.height <= 1440), "Funding outside the pilot inspection range");
  function checkInputs(transaction) {
    assert.ok(Array.isArray(transaction?.vin) && transaction.vin.length > 0, "Missing transaction inputs");
    assert.ok(transaction.vin.every(input => input.coinbase !== undefined ||
      (/^[a-f0-9]{64}$/.test(input.txid) && Number.isInteger(input.vout))), "Invalid transaction inputs");
    assert.ok(!transaction.vin.some(input => input.txid === p.txid && input.vout === p.vout),
      "Output already spent or has a pending spend");
  }
  let history;
  if (reserveScan && height - block.height > 1440) {
    assert.equal(block.hash, tx.blockhash, "Wrong reserve funding block");
    history = await require("./reserve-history.cjs").scanHistory(
      rpc, p, script, block, height, tip, checkInputs, reserveScan);
  } else {
    for (let n = block.height; n <= height; n++) {
      const hash = await rpc("getblockhash", n);
      const current = n === block.height ? block : await rpc("getblock", hash, true);
      assert.ok(current.hash === hash && current.height === n && Array.isArray(current.tx)
        && current.tx.length > 0, "Missing active block transactions");
      if (n === block.height) assert.ok(hash === tx.blockhash && current.tx.some(entry => entry.txid === p.txid),
        "Funding transaction missing from its block");
      for (const transaction of current.tx) checkInputs(transaction);
    }
  }
  const mempool = async () => {
    const ids = await rpc("getrawmempool");
    assert.ok(Array.isArray(ids) && ids.every(id => /^[a-f0-9]{64}$/.test(id)), "Invalid mempool snapshot");
    return ids.sort();
  };
  const before = await mempool();
  for (const id of before) {
    const pending = await rpc("getrawtransaction", id, true);
    assert.equal(pending.txid, id);
    checkInputs(pending);
  }
  assert.deepEqual(await mempool(), before, "Gridcoin mempool changed. Retry inspection.");
  assert.equal(await rpc("getbestblockhash"), tip, "Gridcoin tip changed. Retry inspection.");
  return { blockhash: tx.blockhash, confirmations: tx.confirmations,
    ...(reserveScan ? { tip, ...history } : {}) };
}

async function deployment(p) {
  const { PublicKey } = require("@solana/web3.js");
  const { Program } = require("@anchor-lang/core");
  const connection = await devnetConnection();
  const program = new Program(require("../target/idl/wgrc_bridge.json"), { connection });
  assert.equal(program.programId.toBase58(), programId);
  const pda = (seed, ...args) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...args], program.programId)[0];
  const bridge = pda("bridge");
  const mint = pda("mint");
  const set = await program.account.validatorSet.fetch(pda("validator_set", bridge.toBuffer()), "finalized");
  assert.ok(set.bridge.equals(bridge) && set.threshold === 2 && set.version.toString() === "1"
    && new Set(set.validators.map(String)).size === 3, "Unexpected pilot validator set");
  assert.ok(typeof p.recipient === "string" && PublicKey.isOnCurve(p.recipient)
    && !new PublicKey(p.recipient).equals(PublicKey.default), "Invalid recipient");
  const bytes = payload(p, { genesis: new PublicKey(await connection.getGenesisHash()).toBuffer(),
    program: program.programId.toBuffer(), bridge: bridge.toBuffer(), mint: mint.toBuffer(),
    recipient: new PublicKey(p.recipient).toBuffer(), version: BigInt(set.version.toString()) });
  const accounts = mintAccounts(program.programId, bytes);
  const used = await connection.getMultipleAccountsInfo([
    accounts.swap, accounts.depositReceipt, accounts.outpoint,
  ], "finalized");
  assert.ok(used.every(account => account === null), "Swap or outpoint already used");
  await require("./supply-limit.cjs").assertDepositCapacity(BigInt(p.amountBaseUnits));
  return { bytes, connection, validators: set.validators.map(String) };
}

function mintAccounts(id, bytes) {
  const { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY } = require("@solana/web3.js");
  const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");
  const pda = (seed, ...args) => PublicKey.findProgramAddressSync([Buffer.from(seed), ...args], id)[0];
  const bridge = pda("bridge");
  const swap = pda("swap", bytes.subarray(180, 212));
  const legacy = sha(Buffer.concat([Buffer.from("WGRC-DEPOSIT-V1\0"), genesis, bytes.subarray(344, 380)]));
  return {
    bridge, mint: pda("mint"), swap, vault: pda("swap_vault", swap.toBuffer()),
    validatorSet: pda("validator_set", bridge.toBuffer()), supplyLimit: pda("supply_limit"),
    outpoint: pda("swap_deposit_outpoint", bytes.subarray(344, 376), bytes.subarray(376, 380)),
    depositReceipt: pda("deposit", legacy), instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  };
}

function approvalInstructions(bytes, validators, approvals) {
  const { ed25519 } = require("@noble/curves/ed25519");
  const { Ed25519Program, PublicKey } = require("@solana/web3.js");
  const message = sha(bytes);
  assert.equal(approvals.length, 2, "Supply exactly two approvals");
  const seen = new Set();
  return approvals.map(({ validator, digest, signature }) => {
    assert.ok(validators.includes(validator), "Unknown validator");
    assert.ok(!seen.has(validator), "Duplicate validator");
    seen.add(validator);
    assert.ok(digest === message.toString("hex"), "Approval digest mismatch");
    const publicKey = new PublicKey(validator).toBuffer();
    assert.ok(typeof signature === "string" && signature.length === 88, "Invalid approval encoding");
    const raw = Buffer.from(signature, "base64");
    assert.ok(raw.length === 64 && raw.toString("base64") === signature &&
      ed25519.verify(raw, message, publicKey, { zip215: false }), "Invalid approval signature");
    return Ed25519Program.createInstructionWithPublicKey({ publicKey, message, signature: raw });
  });
}

async function submitMint(program, bytes, validators, approvals) {
  const { BN } = require("@anchor-lang/core");
  const { PublicKey } = require("@solana/web3.js");
  const instructions = approvalInstructions(bytes, validators, approvals);
  // Decode the exact signed payload. Never take separate transaction terms from the caller.
  const u64 = offset => new BN(bytes.readBigUInt64LE(offset).toString());
  const terms = {
    secretHash: [...bytes.subarray(180, 212)], gross: u64(212), net: u64(220),
    feeBps: bytes.readUInt16LE(228), t1: u64(230), t2: u64(238),
    recipient: new PublicKey(bytes.subarray(246, 278)),
    claimKey: [...bytes.subarray(278, 311)], refundKey: [...bytes.subarray(311, 344)],
    txid: [...bytes.subarray(344, 376)], vout: bytes.readUInt32LE(376),
    scriptHash: [...bytes.subarray(380, 412)],
  };
  const accounts = mintAccounts(program.programId, bytes);
  const signature = await program.methods.mintHtlcDeposit(terms)
    .accountsStrict({ ...accounts, payer: program.provider.wallet.publicKey })
    .preInstructions(instructions).rpc();
  return { signature, swap: String(accounts.swap), vault: String(accounts.vault) };
}

async function signDeposit(hash, refundKey) {
  const { secp256k1 } = require("@noble/curves/secp256k1");
  assert.ok(!process.stdin.isTTY, "Pipe the user's compressed refund WIF through stdin");
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    assert.ok(input.length <= 128, "Invalid compressed WIF input");
  }
  const wif = Buffer.from(require("bs58").decode(input.trim()));
  try {
    assert.ok(wif.length === 38 && wif[33] === 1 &&
      sha(sha(wif.subarray(0, 34))).subarray(0, 4).equals(wif.subarray(34)), "Invalid compressed WIF");
    const key = wif.subarray(1, 33);
    assert.ok(Buffer.from(secp256k1.getPublicKey(key)).toString("hex") === refundKey,
      "Refund key mismatch");
    return secp256k1.sign(hash, key, { lowS: true }).toCompactHex();
  } finally { wif.fill(0); }
}

async function main() {
  const [mode, input, ...files] = process.argv.slice(2);
  const counts = { inspect: 0, preflight: 0, export: 1, attest: 1, mint: 2 };
  assert.ok(input && counts[mode] === files.length && files.every(Boolean),
    "Use export RECOVERY PROPOSAL | preflight PROPOSAL | inspect PROPOSAL | attest PROPOSAL APPROVAL | mint PROPOSAL APPROVAL1 APPROVAL2");
  const [output] = files;
  const record = JSON.parse(fs.readFileSync(input, "utf8"));
  const p = Object.fromEntries(fields.map(key => [key, record[key]]));
  if (mode === "export") {
    const { checksum, ...saved } = record;
    assert.ok(sha(Buffer.from(JSON.stringify(saved))).toString("hex") === checksum, "Recovery checksum mismatch");
  } else {
    assert.ok(Object.keys(record).every(key => fields.includes(key) || key === "depositorSignature"),
      "Expected only the public proposal");
    Object.assign(process.env, bridgeRpc());
  }
  const { bytes, connection, validators } = await deployment(p);
  const hash = sha(Buffer.concat([Buffer.from("wGRC-depositor"), bytes]));
  const { secp256k1 } = require("@noble/curves/secp256k1");
  if (mode === "export") {
    const depositorSignature = await signDeposit(hash, p.refundKey);
    save(output, { ...p, depositorSignature });
    return;
  }
  assert.ok(/^[a-f0-9]{128}$/.test(record.depositorSignature)
    && secp256k1.verify(record.depositorSignature, hash, p.refundKey, { lowS: true }),
  "Invalid depositor authorization");
  const { rpc } = await testnetRpc();
  const script = await reconstruct(rpc, p);
  assert.ok(script.address === p.address && script.scriptHash === p.scriptHash, "Contract mismatch");
  const slot = await connection.getSlot("finalized");
  const solTime = await connection.getBlockTime(slot);
  const tipHash = await rpc("getbestblockhash");
  const tip = await rpc("getblock", tipHash, true);
  const evidence = mode === "preflight" ? { funding: "unchecked" } :
    await inspectFunding(rpc, p, script.outputScript);
  assert.equal(await rpc("getbestblockhash"), tipHash, "Gridcoin tip changed. Retry inspection.");
  const tipTime = typeof tip.time === "string" ? Date.parse(tip.time) / 1000 : tip.time;
  checkTimes(p, tipTime, solTime);
  const digest = sha(bytes);
  if (mode === "mint") {
    const { AnchorProvider, Program, Wallet } = require("@anchor-lang/core");
    const approvals = files.map(file => JSON.parse(fs.readFileSync(file, "utf8")));
    const provider = new AnchorProvider(connection, Wallet.local(), {
      commitment: "finalized", preflightCommitment: "confirmed",
    });
    const program = new Program(require("../target/idl/wgrc_bridge.json"), provider);
    Object.assign(evidence, await submitMint(program, bytes, validators, approvals));
  }
  if (mode === "attest") {
    const { ed25519 } = require("@noble/curves/ed25519");
    const { Keypair } = require("@solana/web3.js");
    assert.ok(process.env.WGRC_ATTESTER_KEYPAIR, "Set WGRC_ATTESTER_KEYPAIR");
    const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.WGRC_ATTESTER_KEYPAIR, "utf8"))));
    const validator = signer.publicKey.toBase58();
    assert.ok(validators.includes(validator), "Signer outside the configured set");
    const signature = ed25519.sign(digest, signer.secretKey.subarray(0, 32));
    save(output, { validator, digest: digest.toString("hex"), signature: Buffer.from(signature).toString("base64") });
  }
  console.log({ mode, ...evidence, slot, txid: p.txid, vout: p.vout, recipient: p.recipient,
    amountBaseUnits: p.amountBaseUnits, digest: digest.toString("hex") });
}

module.exports = { approvalPrefix, payload, checkTimes, inspectFunding, approvalInstructions, submitMint };
if (require.main === module) main().catch(error => {
  console.error(error instanceof SyntaxError ? "Invalid JSON input" : error.message);
  process.exitCode = 1;
});
