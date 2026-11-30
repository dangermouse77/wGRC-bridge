const { test } = require("node:test");
const assert = require("node:assert/strict");
const { reserveBalance, coverageLabel } = require("../scripts/reserve-balance.cjs");

test("reserve balance includes bare public-key outputs only for the reserve key", async () => {
  const reserve = { address: { ismine: true, address: "reserve" },
    script: "76a914bb21fc32966f3c080c94a65614c2e43cf60e0d0088ac" };
  const p2pk = "21030348a3936550fa141b3b96a6be5f70c4b989fa00b4709c0c6c20e61336cacc60ac";
  const outputs = [
    { txid: "a", vout: 0, confirmations: 4, amount: "887397900000", scriptPubKey: reserve.script },
    { txid: "b", vout: 0, confirmations: 445, amount: "7986213021291", scriptPubKey: p2pk },
    { txid: "c", vout: 0, confirmations: 445, amount: "999", scriptPubKey: p2pk.replace(/^2103/, "2102") },
    { txid: "d", vout: 0, confirmations: 445, amount: "999", scriptPubKey: p2pk + "00" },
  ];
  const rpc = async (method) => method === "getbestblockhash" ? "tip" : outputs;
  const total = await reserveBalance(rpc, reserve, BigInt);
  assert.equal(total, 8873610921291n);
  assert.equal(coverageLabel(total, 8785800000000n, 8), "Covered");
});
test("coverage uses outstanding supply and exact integer precision", () => {
  assert.equal(coverageLabel(83n, 83n, 8), "Covered");
  assert.equal(coverageLabel(82n, 83n, 8), "!! Uncovered !!");
  assert.equal(coverageLabel(84n, 83n, 8), "Covered");
  assert.equal(coverageLabel(100000000n, 1000000000n, 9), "Covered");
});
test("reserve balance excludes other wallet addresses and rejects unstable snapshots", async () => {
  const reserve = { address: { ismine: true, address: "reserve" }, script: "ours" };
  const outputs = [{ txid: "a", vout: 0, confirmations: 3, amount: "123", scriptPubKey: "ours" },
    { txid: "b", vout: 0, confirmations: 3, amount: "999", scriptPubKey: "other" }];
  const rpc = async (method) => method === "getbestblockhash" ? "tip" : outputs;
  assert.equal(await reserveBalance(rpc, reserve, BigInt), 123n);
  let tip = 0;
  await assert.rejects(reserveBalance(async (method) => method === "getbestblockhash" ? ++tip : outputs,
    reserve, BigInt), /tip changed/);
  outputs.push(outputs[0]);
  await assert.rejects(reserveBalance(rpc, reserve, BigInt), /Duplicate/);
});
