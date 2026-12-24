const test = require("node:test");
const assert = require("node:assert/strict");
const { inspectTransaction, withdrawalPayload } = require("../scripts/withdrawal-inspect.cjs");

test("withdrawal approval commits to both chains and the exact unsigned transaction", () => {
  const state = {
    claimKey: "02" + "01".repeat(32), secretHash: "02".repeat(32),
    amountBaseUnits: "100000000", t1: 40000, t2: 18400, owner: Buffer.alloc(32, 3),
    deployment: { genesis: Buffer.alloc(32, 4), program: Buffer.alloc(32, 5),
      mint: Buffer.alloc(32, 6), bridge: Buffer.alloc(32, 7), version: 1n },
  };
  const build = () => withdrawalPayload(state, Buffer.alloc(32, 8), "09".repeat(32),
    { index: 1, commitment: Buffer.alloc(32, 10) });
  const bytes = build();
  assert.equal(bytes.length, 444);
  assert.equal(bytes[11], 2);
  assert.equal(bytes.readUInt32LE(408), 1);
  assert.deepEqual(bytes.subarray(412), Buffer.alloc(32, 10));
  state.deployment.version++;
  assert.notDeepEqual(build(), bytes);
});

test("reserve input, HTLC, change, fee and unsigned serialization checks", async () => {
  const txid = "01".repeat(32);
  const blockhash = "02".repeat(32);
  const output = (n, value, hex) => ({ n, value, scriptPubKey: { hex } });
  const tx = { locktime: 0, time: 1, vin: [{ txid, vout: 0 }],
    vout: [output(0, "1", "htlc"), output(1, "0.999", "reserve")] };
  const previous = { txid, confirmations: 6, blockhash, vout: [output(0, "2", "reserve")] };
  const rpc = async (method, arg) => {
    if (method === "getblock") return { hash: blockhash, height,
      tx: [{ txid, vin: [{ coinbase: "00" }] }] };
    if (method === "getblockhash") height = arg;
    return { decoderawtransaction: tx, getrawtransaction: previous, getblockhash: blockhash,
      getbestblockhash: blockhash, getblockcount: 10, getrawmempool: [],
      createrawtransaction: "0200000000000000aa" }[method];
  };
  let height = 5;
  const check = (hex = "0200000001000000aa") => {
    height = 5;
    return inspectTransaction(rpc, hex, 100000000n, { outputScript: "htlc", address: "user" },
      "reserve", 100000n);
  };
  assert.equal((await check()).fee, "100000");
  await assert.rejects(check("0200000001000000aabb"), /canonical/);
  tx.vout[1].value = "0.9";
  await assert.rejects(check(), /fee/);
  tx.vout[1].scriptPubKey.hex = "foreign";
  await assert.rejects(check(), /Change/);
  tx.vout[0].value = "0.99";
  await assert.rejects(check(), /HTLC/);
  tx.vin.push(tx.vin[0]);
  await assert.rejects(check(), /Duplicate/);
  previous.vout[0].scriptPubKey.hex = "foreign";
  await assert.rejects(check(), /output mismatch/);
});
