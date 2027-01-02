const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { inspectProposal, reserve } = require("./withdrawal-inspect.cjs");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { testnetRpc } = require("./gridcoin-deposit.cjs");
const { save } = require("./htlc-deposit.cjs");

function unsignedBytes(hex, inputCount, redeemScript, signatures = []) {
  assert.match(hex, /^(?:[a-f0-9]{2})+$/);
  const bytes = Buffer.from(hex, "hex");
  let cursor = 8; // Gridcoin version and transaction time.
  function compactSize() {
    const prefix = bytes.readUInt8(cursor++);
    if (prefix < 253) return prefix;
    assert.equal(prefix, 253);
    const size = bytes.readUInt16LE(cursor);
    cursor += 2;
    assert.ok(size >= 253);
    return size;
  }
  assert.equal(compactSize(), inputCount);
  const pieces = [bytes.subarray(0, cursor)];
  for (let i = 0; i < inputCount; i++) {
    pieces.push(bytes.subarray(cursor, cursor + 36), Buffer.from([0]));
    cursor += 36;
    const size = compactSize();
    const end = cursor + size;
    assert.ok(end + 4 <= bytes.length);
    if (size) {
      assert.equal(bytes[cursor++], 0, "Expected multisig dummy");
      const pushes = [];
      while (cursor < end) {
        const opcode = bytes[cursor++];
        const length = opcode === 76 ? bytes.readUInt8(cursor++) : opcode;
        assert.ok((opcode <= 76) && cursor + length <= end);
        pushes.push(bytes.subarray(cursor, cursor += length));
      }
      assert.equal(pushes.pop()?.toString("hex"), redeemScript, "Wrong reserve redeem script");
      assert.ok(pushes.filter(push => push.length).length >= 1 && pushes.length <= 2);
      signatures.push(pushes.filter(push => push.length));
      for (const push of pushes.filter(push => push.length)) {
        assert.equal(push.at(-1), 1, "Reserve signatures must use SIGHASH_ALL");
      }
    }
    cursor = end;
    pieces.push(bytes.subarray(cursor, cursor += 4));
  }
  return Buffer.concat([...pieces, bytes.subarray(cursor)]).toString("hex");
}

async function reserveRedeemScript(rpc, expectedScript) {
  const info = await rpc("validateaddress", reserve);
  const script = info.hex;
  assert.ok(info.isvalid && info.isscript && info.sigsrequired === 2 &&
    typeof script === "string" && /^5221(?:02|03)[a-f0-9]{64}21(?:02|03)[a-f0-9]{64}21(?:02|03)[a-f0-9]{64}53ae$/.test(script),
    "Expected the registered compressed 2-of-3 reserve redeem script");
  const sha = createHash("sha256").update(script, "hex").digest();
  const hash = createHash("ripemd160").update(sha).digest("hex");
  assert.equal("a914" + hash + "87", expectedScript);
  return script;
}

async function verifyBytes(context, hex) {
  const redeem = await reserveRedeemScript(context.rpc, context.reserveScript);
  assert.equal(unsignedBytes(hex, context.inputs.length, redeem), context.proposal.unsignedHex,
    "Signed bytes differ from the authorized unsigned transaction");
  const previous = context.inputs.map(input => ({
    ...input, scriptPubKey: context.reserveScript, redeemScript: redeem,
  }));
  return previous;
}

async function sign(context, prior) {
  assert.ok(context.bound, "Finalized funding authorization required");
  const hex = prior?.signedHex ?? context.proposal.unsignedHex;
  if (prior) {
    assert.equal(prior.digest, context.report.digest);
    assert.equal(prior.complete, false, "Expected a partial signing artifact");
  }
  const previous = await verifyBytes(context, hex);
  // The default wallet key source signs with SIGHASH_ALL.
  const signed = await context.rpc("signrawtransaction", hex, previous);
  await verifyBytes(context, signed.hex);
  assert.notEqual(signed.hex, hex, "Wallet did not add a signature");
  assert.equal(signed.complete, Boolean(prior),
    prior ? "Second wallet must complete the multisig" : "First wallet must produce a partial signature");
  const { txid } = await context.rpc("decoderawtransaction", signed.hex);
  assert.match(txid, /^[a-f0-9]{64}$/);
  return { digest: context.report.digest, signedHex: signed.hex, complete: signed.complete, txid };
}

async function known(rpc, record) {
  const tx = await rpc("getrawtransaction", record.txid, true).catch(error => {
    if (error.rpcCode !== -5) throw error;
    return null;
  });
  if (tx) assert.equal(tx.txid, record.txid);
  return tx;
}

async function broadcast(context, record) {
  assert.ok(context.bound && record.complete === true && record.digest === context.report.digest);
  const previous = await verifyBytes(context, record.signedHex);
  const decoded = await context.rpc("decoderawtransaction", record.signedHex);
  assert.equal(decoded.txid, record.txid);
  const verified = await context.rpc("signrawtransaction", record.signedHex, previous, [], "ALL");
  assert.ok(verified.complete && verified.hex === record.signedHex, "Native multisig verification failed");
  assert.equal(await context.rpc("sendrawtransaction", record.signedHex), record.txid);
  return record.txid;
}

async function main() {
  const [mode, file, artifact, priorFile, extra] = process.argv.slice(2);
  assert.ok(file && artifact && !extra && (mode === "sign" || (mode === "broadcast" && !priorFile)),
    "Use sign PROPOSAL OUTPUT [PRIOR_ARTIFACT] | broadcast PROPOSAL COMPLETED_ARTIFACT");
  const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
  const proposal = read(file);
  const inspect = () => inspectProposal(proposal.swap, () => proposal.unsignedHex);
  if (mode === "sign") {
    assert.ok(!fs.existsSync(artifact), "Reuse the saved signing artifact");
    const result = await sign(await inspect(), priorFile && read(priorFile));
    save(artifact, result);
    console.log({ txid: result.txid, complete: result.complete, artifact });
    return;
  }
  const record = read(artifact);
  assert.equal(record.complete, true, "Expected a completed signing artifact");
  assert.match(record.txid, /^[a-f0-9]{64}$/);
  Object.assign(process.env, bridgeRpc());
  const { rpc } = await testnetRpc();
  const decoded = await rpc("decoderawtransaction", record.signedHex);
  assert.equal(decoded.txid, record.txid);
  if (await known(rpc, record)) {
    console.log({ txid: record.txid, status: "already known" });
    return;
  }
  console.log({ txid: await broadcast(await inspect(), record), status: "broadcast" });
}

module.exports = { unsignedBytes, sign, known, broadcast, reserveRedeemScript };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
