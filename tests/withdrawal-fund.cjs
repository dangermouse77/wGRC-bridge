const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { unsignedBytes, known, sign, broadcast } = require("../scripts/withdrawal-fund.cjs");

test("strip only multisig input scripts from Gridcoin wire bytes", () => {
  const prefix = "020000000100000001" + "12".repeat(32) + "01000000";
  const suffix = "ffffffff01010000000000000001510000000000";
  const redeem = "52";
  const partial = prefix + "0700023001000152" + suffix;
  const complete = prefix + "09000230010231010152" + suffix;
  const unsigned = prefix + "00" + suffix;
  assert.equal(unsignedBytes(partial, 1, redeem), unsigned);
  assert.equal(unsignedBytes(complete, 1, redeem), unsigned);
  assert.notEqual(unsignedBytes(complete + "00", 1, redeem), unsigned);
  assert.throws(() => unsignedBytes(complete, 1, "53"), /redeem script/);
  assert.throws(() => unsignedBytes(complete.replace("023001", "023081"), 1, redeem), /SIGHASH_ALL/);
});

test("recover a known transaction by txid and propagate RPC failures", async () => {
  const record = { txid: "12".repeat(32) };
  assert.equal(await known(async () => record, record), record);
  assert.equal(await known(async () => {
    throw Object.assign(new Error("unknown"), { rpcCode: -5 });
  }, record), null);
  await assert.rejects(known(async () => { throw new Error("timeout"); }, record), /timeout/);
});

test("two wallets sign sequentially and broadcast verifies the persisted bytes", async () => {
  const redeem = "52" + [1, 2, 3].map(i => "2102" + String(i).repeat(64)).join("") + "53ae";
  const reserveScript = "a914" + createHash("ripemd160")
    .update(createHash("sha256").update(redeem, "hex").digest()).digest("hex") + "87";
  const prefix = "020000000100000001" + "12".repeat(32) + "01000000";
  const suffix = "ffffffff01010000000000000001510000000000";
  const unsignedHex = prefix + "00" + suffix;
  const signedHex = count => {
    const script = "00" + "023001".repeat(count) + "4c69" + redeem;
    return prefix + (script.length / 2).toString(16) + script + suffix;
  };
  const txid = "cd".repeat(32);
  const context = { bound: true, report: { digest: "digest" }, proposal: { unsignedHex },
    reserveScript, inputs: [{ txid: "12".repeat(32), vout: 1 }] };
  const wallet = count => async (method, hex, previous, keys) => {
    if (method === "validateaddress") return { isvalid: true, isscript: true, sigsrequired: 2, hex: redeem };
    if (method === "decoderawtransaction") return { txid };
    if (method === "sendrawtransaction") {
      assert.equal(hex, signedHex(2));
      return txid;
    }
    assert.equal(method, "signrawtransaction");
    assert.equal(previous[0].redeemScript, redeem);
    if (keys) {
      assert.deepEqual(keys, []);
      return { complete: true, hex };
    }
    assert.equal(hex, count === 1 ? unsignedHex : signedHex(1));
    return { hex: signedHex(count), complete: count === 2 };
  };
  await assert.rejects(sign({ ...context, bound: false }), /authorization required/);
  const partial = await sign({ ...context, rpc: wallet(1) });
  assert.equal(partial.complete, false);
  const completed = await sign({ ...context, rpc: wallet(2) }, partial);
  assert.equal(completed.complete, true);
  assert.equal(await broadcast({ ...context, rpc: wallet(2) }, completed), txid);
  await assert.rejects(broadcast({ ...context, rpc: wallet(2) },
    { ...completed, signedHex: completed.signedHex + "00" }), /authorized unsigned/);
});
