const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { baseUnits, testnetRpc } = require("./gridcoin-deposit.cjs");

const CLAIM = "03a1708f41794bd6efb9d860c3343e42a86571613781985c894b413dff681fe054";
const sha = bytes => createHash("sha256").update(bytes).digest();
const now = () => Math.floor(Date.now() / 1000);

function checkTime(record) {
  assert.ok(Number.isSafeInteger(record.t1) && Number.isSafeInteger(record.t2)
    && record.t1 - record.t2 >= 21600 && record.t2 - now() >= 28800,
  "Insufficient first-leg funding time. Check the saved transaction before preparing another.");
}

async function contract(rpc, record) {
  const wallet = await rpc("validateaddress", record.refundAddress);
  assert.ok(wallet.isvalid && wallet.ismine && wallet.iscompressed && wallet.pubkey === record.refundKey,
    "Use the original Testnet refund wallet.");
  assert.match(record.refundKey, /^0[23][a-f0-9]{64}$/);
  assert.ok(record.refundKey !== CLAIM && record.claimKey === CLAIM);
  assert.ok(/^[a-f0-9]{64}$/.test(record.secret)
    && sha(Buffer.from(record.secret, "hex")).toString("hex") === record.secretHash,
  "Invalid saved preimage or hash.");
  return reconstruct(rpc, record);
}

async function reconstruct(rpc, record) {
  assert.ok(record.claimKey === CLAIM && record.refundKey !== CLAIM);
  return reconstructHtlc(rpc, record);
}

async function reconstructHtlc(rpc, record) {
  assert.match(record.claimKey, /^0[23][a-f0-9]{64}$/);
  assert.match(record.refundKey, /^0[23][a-f0-9]{64}$/);
  assert.match(record.secretHash, /^[a-f0-9]{64}$/);
  const timeout = Buffer.alloc(4);
  timeout.writeInt32LE(record.t1);
  const redeemScript = "6382012088a820" + record.secretHash + "8821" + record.claimKey
    + "ac6704" + timeout.toString("hex") + "b17521" + record.refundKey + "ac68";
  const created = await rpc("createhtlc", record.claimKey, record.refundKey, record.secretHash, record.t1);
  const decoded = await rpc("decodescript", redeemScript);
  assert.ok(decoded.htlc?.preimage_size === 32 && /^2[1-9A-HJ-NP-Za-km-z]{33,34}$/.test(decoded.p2sh)
    && Object.values(created).includes(redeemScript) && Object.values(created).includes(decoded.p2sh),
  "Gridcoin HTLC script or address mismatch. Check the pinned wallet build.");
  const scriptHash = sha(Buffer.from(redeemScript, "hex"));
  const hash160 = createHash("ripemd160").update(scriptHash).digest("hex");
  return { redeemScript, scriptHash: scriptHash.toString("hex"), address: decoded.p2sh,
    outputScript: "a914" + hash160 + "87" };
}

async function funding(rpc, record) {
  const tx = await rpc("decoderawtransaction", record.signedHex);
  assert.match(tx.txid, /^[a-f0-9]{64}$/);
  const outputs = tx.vout.filter(out => out.scriptPubKey.hex === record.outputScript);
  assert.ok(outputs.length === 1 && baseUnits(outputs[0].value) === BigInt(record.amountBaseUnits),
    "Expected exactly one HTLC output for the requested amount.");
  const vout = tx.vout.indexOf(outputs[0]);
  assert.equal(outputs[0].n, vout);
  for (const output of tx.vout) {
    if (output === outputs[0]) continue;
    const addresses = output.scriptPubKey.addresses ?? [output.scriptPubKey.address];
    assert.ok(addresses.length === 1 && addresses[0] && (await rpc("validateaddress", addresses[0])).ismine,
      "Unexpected change destination.");
  }
  return { txid: tx.txid, vout };
}

async function prepare(rpc, amount, recipient) {
  const { createHtlcSecret } = await import("../clients/htlc-preimage.mjs");
  const { preimage, hash } = await createHtlcSecret();
  const refundAddress = await rpc("getnewaddress", "wGRC-HTLC-User-Refund");
  const refundKey = (await rpc("validateaddress", refundAddress)).pubkey;
  const t2 = now() + 12 * 3600;
  const record = { network: "Gridcoin Testnet", recipient, amountBaseUnits: String(baseUnits(amount)),
    secret: Buffer.from(preimage).toString("hex"), secretHash: Buffer.from(hash).toString("hex"),
    claimKey: CLAIM, refundAddress, refundKey, t2, t1: t2 + 21600 };
  Object.assign(record, await contract(rpc, record));
  const raw = await rpc("createrawtransaction", [], { [record.address]: amount });
  const funded = await rpc("fundrawtransaction", raw);
  const signed = await rpc("signrawtransaction", funded.hex);
  assert.ok(signed.complete && /^(?:[a-f0-9]{2})+$/.test(signed.hex), "Funding signature incomplete.");
  record.signedHex = signed.hex;
  record.fee = funded.fee;
  return Object.assign(record, await funding(rpc, record));
}

function save(file, record) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(record, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const directory = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

async function main() {
  const [mode, file, amount, recipient, ...extra] = process.argv.slice(2);
  assert.ok(file && !extra.length && (mode === "prepare" ? recipient && amount :
    ["broadcast", "status"].includes(mode) && amount === undefined),
  "Usage: htlc-deposit.cjs prepare FILE GRC SOLANA_RECIPIENT | broadcast FILE | status FILE");
  const { rpc } = await testnetRpc();
  const { PublicKey } = require("@solana/web3.js");
  const { assertDepositCapacity } = require("./supply-limit.cjs");
  let record;
  let state = "prepared";
  if (mode === "prepare") {
    assert.ok(!fs.existsSync(file), "Choose a new recovery filename.");
    assert.ok(PublicKey.isOnCurve(recipient) && !new PublicKey(recipient).equals(PublicKey.default));
    assert.ok(baseUnits(amount) > 0n);
    await assertDepositCapacity(baseUnits(amount));
    record = await prepare(rpc, amount, recipient);
    record.checksum = sha(Buffer.from(JSON.stringify(record))).toString("hex");
    save(file, record);
  } else {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
    const { checksum, ...saved } = record;
    assert.ok(checksum === sha(Buffer.from(JSON.stringify(saved))).toString("hex"),
      "Recovery file changed. Restore the original backup.");
    assert.equal(record.network, "Gridcoin Testnet");
    const expected = { ...await contract(rpc, record), ...await funding(rpc, record) };
    for (const [key, value] of Object.entries(expected)) assert.equal(record[key], value);
    const known = await rpc("getrawtransaction", record.txid, true).catch(error => {
      if (error.rpcCode !== -5) throw error;
      return null;
    });
    if (known) {
      assert.equal(known.txid, record.txid);
      state = { confirmations: known.confirmations ?? 0, blockhash: known.blockhash };
    } else if (mode === "broadcast") {
      await assertDepositCapacity(BigInt(record.amountBaseUnits));
      checkTime(record);
      assert.equal(await rpc("sendrawtransaction", record.signedHex), record.txid);
      state = "broadcast";
    } else state = "unknown to this node";
  }
  const { txid, vout, address, amountBaseUnits, fee, t1, t2, secretHash } = record;
  console.log(JSON.stringify({ state, txid, vout, address, amountBaseUnits, fee, t1, t2,
    recipient: record.recipient, secretHash }, null, 2));
}

module.exports = { prepare, funding, contract, checkTime, save, reconstruct, reconstructHtlc };
if (require.main === module) main().catch(error => {
  console.error(error instanceof SyntaxError ? "Invalid recovery JSON." : error.message);
  process.exitCode = 1;
});
