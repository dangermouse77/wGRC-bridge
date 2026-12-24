const test = require("node:test");
const assert = require("node:assert/strict");
const { recoveryPayload, checkEvidence } = require("../scripts/withdrawal-recover.cjs");
const funding = "11".repeat(32);
const spend = "22".repeat(32);
const blockhash = "33".repeat(32);

test("recovery binds the exact funding digest, kind and spend", () => {
  const bound = Buffer.alloc(444, 2);
  const msg = recoveryPayload(bound, funding, spend);
  assert.equal(msg.length, 309);
  assert.equal(msg[11], 3);
  assert.equal(msg[244], 1);
  assert.equal(msg.subarray(245).toString("hex"), funding + spend);
  assert.equal(recoveryPayload(bound, null, spend)[244], 2);
  bound[443]++;
  assert.notDeepEqual(msg, recoveryPayload(bound, funding, spend));
  assert.throws(() => recoveryPayload(bound, funding, funding));
  assert.throws(() => recoveryPayload(bound, null, "00".repeat(32)));
});

test("confirmed reserve refund or proven conflict only", async () => {
  const contract = { outputScript: "htlc", redeemScript: "ab".repeat(116) };
  const prefix = "020000000100000001" + "12".repeat(32) + "01000000";
  const suffix = "ffffffff01010000000000000001510000000000";
  const proposal = prefix + "00" + suffix;
  const sig = "09" + "01".repeat(9);
  const input = { txid: funding, vout: 0, scriptSig: { hex: sig + "004c74" + contract.redeemScript } };
  const output = { value: 0.999, scriptPubKey: { hex: "reserve" } };
  const tx = { txid: spend, confirmations: 6, blockhash, vin: [input], vout: [output] };
  const paid = { ...tx, txid: funding, vout: [{ value: 1, scriptPubKey: { hex: "htlc" } }] };
  const rpc = async (method, a, verbose) => {
    if (method === "getrawtransaction") return a === spend ? tx : verbose ? paid : prefix + "00" + suffix;
    if (method === "getblock") return { height: 1, tx: [tx, paid] };
    if (method === "getblockhash") return blockhash;
    if (method === "validateaddress") return { hex: "520053ae" };
    if (method === "decoderawtransaction") return { vin: [{ txid: "12".repeat(32), vout: 1 }] };
    assert.fail(method);
  };
  const check = source => checkEvidence(rpc, proposal, contract, "reserve", 100000000n, 0, source, spend, 100000n);
  await check(funding);
  tx.confirmations = 5;
  await assert.rejects(check(funding), /six/);
  tx.confirmations = 6;
  output.value = 0.9;
  await assert.rejects(check(funding), /fee/);
  output.value = 0.999;
  input.scriptSig.hex = sig + "514c74" + contract.redeemScript;
  await assert.rejects(check(funding), /branch/);
  await assert.rejects(check(null), /conflicting input/);
  tx.vin = [{ txid: "12".repeat(32), vout: 1 }];
  await check(null);
  output.scriptPubKey.hex = "htlc";
  await assert.rejects(check(null), /reserve-only/);
});
