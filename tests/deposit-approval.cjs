const test = require("node:test");
const assert = require("node:assert/strict");
const { payload, checkTimes, inspectFunding } = require("../scripts/deposit-approval.cjs");

const p = { txid: "ab".repeat(32), vout: 7, secretHash: "cd".repeat(32),
  scriptHash: "ef".repeat(32), amountBaseUnits: "100000001", t1: 37000, t2: 15400,
  claimKey: "03" + "11".repeat(32), refundKey: "02" + "22".repeat(32) };

test("deposit wire order and timing boundaries", () => {
  const deployment = { genesis: Buffer.alloc(32), program: Buffer.alloc(32),
    bridge: Buffer.alloc(32), mint: Buffer.alloc(32), recipient: Buffer.alloc(32, 8), version: 1n };
  const bytes = payload(p, deployment);
  assert.equal(bytes.length, 412);
  assert.equal(bytes.readBigUInt64LE(212), 100000001n);
  assert.equal(bytes.readBigUInt64LE(220), 100000001n);
  assert.equal(bytes.readUInt32LE(376), 7);
  assert.equal(bytes.subarray(380).toString("hex"), p.scriptHash);
  checkTimes(p, 1000, 1000, 1000);
  assert.throws(() => checkTimes(p, 1001, 1000, 1000), /remaining/);
  assert.throws(() => checkTimes(p, 1000, 800, 1000), /Stale/);
});

test("active funding must match the exact unspent output", async () => {
  const out = { n: 7, value: "1.00000001", scriptPubKey: { hex: "abcd" }, confirmations: 6 };
  const blockhash = "cc".repeat(32);
  const replies = { getrawtransaction: { txid: p.txid, vout: { 7: out }, confirmations: 6, blockhash },
    getblockhash: blockhash, getblockcount: 20, getbestblockhash: blockhash, getrawmempool: [] };
  let vin = [{ coinbase: "00" }];
  const check = () => {
    let height = 15;
    return inspectFunding(async (method, arg) => {
      if (method === "getblockhash") height = arg;
      if (method === "getblock") return { hash: blockhash, height,
        tx: [{ txid: p.txid, vin }] };
      return replies[method];
    }, p, "abcd");
  };
  assert.equal((await check()).confirmations, 6);
  vin = [{ txid: p.txid, vout: p.vout }];
  await assert.rejects(check(), /spent/);
  replies.getblockhash = "00".repeat(32);
  await assert.rejects(check(), /active chain/);
  replies.getrawtransaction.confirmations = 5;
  await assert.rejects(check(), /six/);
});
